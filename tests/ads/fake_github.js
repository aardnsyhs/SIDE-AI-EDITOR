/**
 * In-memory GitHub REST double for ADS controller tests.
 *
 * It implements the subset of the Git Data API the controller uses, including
 * the two behaviours the design depends on: atomic ref creation (422 when the
 * ref exists) and non-forced ref updates (fast-forward only). Faults can be
 * injected per method/path to exercise contention and error paths.
 */

'use strict';

const crypto = require('crypto');

function sha1(value) {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function createFakeGitHub({
  repository = 'owner/repo',
  token = 'test-token',
  files = {},
  refs = {},
  pullRequests = {},
  requireAuth = false,
} = {}) {
  const objects = new Map();
  const branchRefs = new Map(Object.entries(refs));
  const calls = [];
  const faults = [];

  function addBlob(content) {
    const sha = sha1(`blob:${content}`);
    objects.set(sha, { type: 'blob', sha, content });
    return sha;
  }

  function addTree(entries) {
    const sha = sha1(`tree:${JSON.stringify(entries)}`);
    objects.set(sha, { type: 'tree', sha, entries: entries.map((entry) => ({ ...entry })) });
    return sha;
  }

  function addCommit({ message, tree, parents = [] }) {
    const sha = sha1(`commit:${message}:${tree}:${parents.join(',')}`);
    objects.set(sha, { type: 'commit', sha, message, tree, parents: [...parents] });
    return sha;
  }

  // Seed the baseline tree so PRD.md/AGENTS.md lookups resolve.
  const seedEntries = Object.keys(files).map((path) => {
    const blobSha = addBlob(files[path]);
    return { path, mode: '100644', type: 'blob', sha: blobSha };
  });
  const seedTree = addTree(seedEntries);
  const seedCommit = addCommit({ message: 'baseline', tree: seedTree, parents: [] });
  if (!branchRefs.has('main')) branchRefs.set('main', seedCommit);

  const prs = new Map(
    Object.entries(pullRequests).map(([number, pr]) => [
      Number(number),
      {
        number: Number(number),
        state: 'open',
        head: { ref: 'feature', sha: seedCommit, repo: { full_name: repository } },
        base: { ref: 'main', sha: branchRefs.get('main'), repo: { full_name: repository } },
        files: [],
        ...pr,
      },
    ]),
  );

  function json(status, payload) {
    return {
      status,
      headers: { get: () => null },
      text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
    };
  }

  function resolveTreeEntries(treeSha) {
    const tree = objects.get(treeSha);
    return tree && tree.entries ? tree.entries : [];
  }

  function findEntry(commitSha, path) {
    const commit = objects.get(commitSha);
    if (!commit) return null;
    return resolveTreeEntries(commit.tree).find((entry) => entry.path === path) || null;
  }

  function consumeFault(method, path) {
    const index = faults.findIndex((fault) => fault.method === method && path.includes(fault.pathContains));
    if (index === -1) return null;
    const [fault] = faults.splice(index, 1);
    return fault;
  }

  async function fetchImpl(rawUrl, init = {}) {
    const url = new URL(rawUrl);
    const method = (init.method || 'GET').toUpperCase();
    const path = decodeURIComponent(url.pathname);
    const headers = init.headers || {};
    calls.push({ method, path, search: url.search, body: init.body ? JSON.parse(init.body) : null });

    if (requireAuth && !String(headers.Authorization || '').startsWith('Bearer ')) {
      return json(401, { message: 'Requires authentication' });
    }
    const fault = consumeFault(method, path);
    if (fault) return json(fault.status, { message: `injected failure (${fault.status})` });

    const prefix = `/repos/${repository}`;
    if (!path.startsWith(prefix)) return json(404, { message: 'Not Found' });
    const rest = path.slice(prefix.length);

    let match;
    if (method === 'GET' && (match = /^\/git\/matching-refs\/heads\/(.+)$/.exec(rest))) {
      const prefixRef = `refs/heads/${match[1]}`;
      const matches = [...branchRefs.entries()]
        .filter(([branch]) => prefixRef.startsWith(`refs/heads/${branch}`) || `refs/heads/${branch}`.startsWith(prefixRef))
        .map(([branch, sha]) => ({ ref: `refs/heads/${branch}`, object: { sha } }));
      return json(200, matches);
    }
    if (method === 'GET' && (match = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) {
      const sha = branchRefs.get(match[1]);
      return sha ? json(200, { ref: `refs/heads/${match[1]}`, object: { sha } }) : json(404, { message: 'Not Found' });
    }
    if (method === 'POST' && rest === '/git/refs') {
      const { ref, sha } = init.body ? JSON.parse(init.body) : {};
      const branch = String(ref || '').replace(/^refs\/heads\//, '');
      if (!ref || !ref.startsWith('refs/heads/') || !sha || !objects.has(sha)) {
        return json(422, { message: 'Reference update failed' });
      }
      if (branchRefs.has(branch)) return json(422, { message: 'Reference already exists' });
      branchRefs.set(branch, sha);
      return json(201, { ref, object: { sha } });
    }
    if (method === 'PATCH' && (match = /^\/git\/refs\/heads\/(.+)$/.exec(rest))) {
      const branch = match[1];
      const { sha, force } = init.body ? JSON.parse(init.body) : {};
      const current = branchRefs.get(branch);
      if (!current) return json(422, { message: 'Reference does not exist' });
      const commit = objects.get(sha);
      if (!commit) return json(422, { message: 'Object does not exist' });
      if (force !== true && commit.parents[0] !== current) {
        return json(422, { message: 'Update is not a fast forward' });
      }
      branchRefs.set(branch, sha);
      return json(200, { object: { sha } });
    }
    if (method === 'DELETE' && (match = /^\/git\/refs\/(heads\/.+)$/.exec(rest))) {
      const branch = match[1].replace(/^heads\//, '');
      if (!branchRefs.has(branch)) return json(422, { message: 'Reference does not exist' });
      branchRefs.delete(branch);
      return json(204, undefined);
    }
    if (method === 'GET' && (match = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest))) {
      const commit = objects.get(match[1]);
      if (!commit) return json(404, { message: 'Not Found' });
      return json(200, {
        sha: commit.sha,
        message: commit.message,
        tree: { sha: commit.tree },
        parents: commit.parents.map((parent) => ({ sha: parent })),
      });
    }
    if (method === 'GET' && (match = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest))) {
      const tree = objects.get(match[1]);
      if (!tree || tree.type !== 'tree') return json(404, { message: 'Not Found' });
      const recursive = url.searchParams.get('recursive') === '1';
      const listing = new Map();
      for (const entry of tree.entries) {
        // Without recursive=1 the real API returns direct children only; entries
        // are stored flat here, so that means paths with no directory separator.
        if (!recursive && entry.path.includes('/')) continue;
        listing.set(entry.path, { ...entry });
        if (!recursive) continue;
        const parts = entry.path.split('/');
        for (let depth = 1; depth < parts.length; depth += 1) {
          const dir = parts.slice(0, depth).join('/');
          if (!listing.has(dir)) {
            listing.set(dir, { path: dir, mode: '040000', type: 'tree', sha: sha1(`dir:${dir}`) });
          }
        }
      }
      return json(200, { sha: tree.sha, tree: [...listing.values()], truncated: false });
    }
    if (method === 'GET' && (match = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest))) {
      const blob = objects.get(match[1]);
      if (!blob || blob.type !== 'blob') return json(404, { message: 'Not Found' });
      return json(200, {
        sha: blob.sha,
        encoding: 'base64',
        content: Buffer.from(blob.content, 'utf8').toString('base64'),
        size: Buffer.byteLength(blob.content, 'utf8'),
      });
    }
    if (method === 'POST' && rest === '/git/blobs') {
      const { content } = init.body ? JSON.parse(init.body) : {};
      const sha = addBlob(content);
      return json(201, { sha });
    }
    if (method === 'POST' && rest === '/git/trees') {
      const { tree = [], base_tree: baseTree } = init.body ? JSON.parse(init.body) : {};
      if (tree.length === 0 && !baseTree) {
        // Mirrors the real API, which refuses to create an empty tree.
        return json(422, { message: 'Invalid tree: empty trees are not supported' });
      }
      const merged = baseTree ? [...resolveTreeEntries(baseTree)] : [];
      for (const entry of tree) {
        const index = merged.findIndex((existing) => existing.path === entry.path);
        if (index >= 0) merged[index] = entry;
        else merged.push(entry);
      }
      const sha = addTree(merged);
      return json(201, { sha, tree: merged });
    }
    if (method === 'POST' && rest === '/git/commits') {
      const { message, tree, parents = [] } = init.body ? JSON.parse(init.body) : {};
      if (!objects.has(tree) || parents.some((parent) => !objects.has(parent))) {
        return json(422, { message: 'Object does not exist' });
      }
      const sha = addCommit({ message, tree, parents });
      return json(201, { sha, tree: { sha }, parents });
    }
    if (method === 'GET' && (match = /^\/contents\/(.+)$/.exec(rest))) {
      const requestedRef = url.searchParams.get('ref');
      const refSha = branchRefs.get(requestedRef) || requestedRef;
      if (!refSha || !objects.has(refSha)) return json(404, { message: 'No commit found for ref' });
      const entry = findEntry(refSha, match[1]);
      if (!entry) return json(404, { message: 'Not Found' });
      const blob = objects.get(entry.sha);
      return json(200, {
        sha: entry.sha,
        path: match[1],
        encoding: 'base64',
        content: Buffer.from(blob.content, 'utf8').toString('base64'),
      });
    }
    if (method === 'GET' && (match = /^\/pulls\/(\d+)$/.exec(rest))) {
      const pr = prs.get(Number(match[1]));
      return pr ? json(200, pr) : json(404, { message: 'Not Found' });
    }
    if (method === 'GET' && (match = /^\/pulls\/(\d+)\/files$/.exec(rest))) {
      const pr = prs.get(Number(match[1]));
      if (!pr) return json(404, { message: 'Not Found' });
      const params = url.searchParams;
      const perPage = Number(params.get('per_page') || 30);
      const page = Number(params.get('page') || 1);
      const start = (page - 1) * perPage;
      return json(200, pr.files.slice(start, start + perPage));
    }
    return json(404, { message: `No fake route for ${method} ${rest}` });
  }

  return {
    fetch: fetchImpl,
    calls,
    objects,
    refs: branchRefs,
    prs,
    repository,
    token,
    seed: { commit: seedCommit, tree: seedTree },
    addCommit,
    addTree,
    addBlob,
    getRefSha: (branch) => branchRefs.get(branch),
    setRef: (branch, sha) => branchRefs.set(branch, sha),
    deleteRef: (branch) => branchRefs.delete(branch),
    setPullRequest: (number, patch) => {
      const id = Number(number);
      const previous = prs.get(id) || {
        number: id,
        state: 'open',
        head: { ref: 'feature', sha: seedCommit, repo: { full_name: repository } },
        base: { ref: 'main', sha: branchRefs.get('main'), repo: { full_name: repository } },
        files: [],
      };
      prs.set(id, { ...previous, ...patch });
    },
    setFiles: (number, filesList) => {
      const pr = prs.get(Number(number));
      pr.files = filesList.map((filename) => (typeof filename === 'string' ? { filename } : filename));
    },
    injectFault: (method, pathContains, status) => faults.push({ method, pathContains, status }),
    resetCalls: () => {
      calls.length = 0;
    },
    countCalls: (method, pathContains) =>
      calls.filter((call) => call.method === method && call.path.includes(pathContains)).length,
  };
}

module.exports = { createFakeGitHub };
