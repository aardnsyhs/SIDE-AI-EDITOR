/**
 * Minimal GitHub REST client for the ADS controller.
 *
 * Uses the Git Data API so ledger writes are commits on a branch (an append-only
 * journal), and so the execution lock can be a ref, whose creation GitHub
 * performs atomically.
 */

'use strict';

const DEFAULT_API_BASE = 'https://api.github.com';

class GitHubApiError extends Error {
  constructor(message, { status, body, url, method } = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status || 0;
    this.body = body || null;
    this.url = url || null;
    this.method = method || null;
  }
}

/** Any 2xx is success; the API is free to choose between 200, 201 and 204. */
function isSuccess(status) {
  return status >= 200 && status < 300;
}

function createGitHubStore({
  token,
  repository,
  fetchImpl = globalThis.fetch,
  apiBase = DEFAULT_API_BASE,
  userAgent = 'side-ads-controller',
} = {}) {
  if (typeof repository !== 'string' || !/^[^/]+\/[^/]+$/.test(repository)) {
    throw new Error('createGitHubStore requires repository as "owner/name"');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('createGitHubStore requires fetch');
  }
  const prefix = `/repos/${repository}`;
  const callLog = [];

  async function request(method, path, { body } = {}) {
    const url = `${apiBase.replace(/\/+$/, '')}${path}`;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': userAgent,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = typeof response.text === 'function' ? await response.text() : '';
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (_err) {
        payload = { raw: text };
      }
    }
    callLog.push({ method, path, status: response.status });
    return { status: response.status, payload };
  }

  async function expectOk(method, path, options) {
    const { status, payload } = await request(method, path, options);
    if (status < 200 || status >= 300) {
      throw new GitHubApiError(`GitHub ${method} ${path} failed with HTTP ${status}`, {
        status,
        body: payload,
        url: path,
        method,
      });
    }
    return payload;
  }

  return {
    repository,
    callLog,

    /**
     * Resolve a branch to a commit SHA.
     *
     * Uses the matching-refs endpoint, which answers 200 with an empty list when
     * nothing matches, so absence is a normal result rather than an error case.
     */
    async getRef(branch) {
      const matches = await expectOk('GET', `${prefix}/git/matching-refs/heads/${branch}`);
      const wanted = `refs/heads/${branch}`;
      const exact = Array.isArray(matches) ? matches.find((entry) => entry.ref === wanted) : null;
      return exact && exact.object ? exact.object.sha : null;
    },

    async createRef(ref, sha) {
      const { status, payload } = await request('POST', `${prefix}/git/refs`, { body: { ref, sha } });
      if (isSuccess(status)) return { ok: true, sha };
      if (status === 422) return { ok: false, code: 'REF_EXISTS', status, body: payload };
      throw new GitHubApiError(`createRef(${ref}) failed with HTTP ${status}`, { status, body: payload });
    },

    async updateRef(branch, sha, { force = false } = {}) {
      const { status, payload } = await request('PATCH', `${prefix}/git/refs/heads/${branch}`, {
        body: { sha, force },
      });
      if (isSuccess(status)) return { ok: true, sha };
      if (status === 422 || status === 409) return { ok: false, code: 'CAS_CONFLICT', status, body: payload };
      throw new GitHubApiError(`updateRef(${branch}) failed with HTTP ${status}`, { status, body: payload });
    },

    async deleteRef(ref) {
      const { status, payload } = await request('DELETE', `${prefix}/git/refs/${ref.replace(/^refs\//, '')}`);
      if (isSuccess(status)) return { ok: true };
      if (status === 404 || status === 422) return { ok: false, code: 'REF_MISSING', status, body: payload };
      throw new GitHubApiError(`deleteRef(${ref}) failed with HTTP ${status}`, { status, body: payload });
    },

    async getCommit(sha) {
      return expectOk('GET', `${prefix}/git/commits/${sha}`);
    },

    async createBlob(content) {
      const payload = await expectOk('POST', `${prefix}/git/blobs`, { body: { content, encoding: 'utf-8' } });
      return payload.sha;
    },

    async createTree(entries, { baseTree } = {}) {
      const body = { tree: entries };
      if (baseTree) body.base_tree = baseTree;
      const payload = await expectOk('POST', `${prefix}/git/trees`, { body });
      return payload.sha;
    },

    async createCommit({ message, tree, parents = [] }) {
      const payload = await expectOk('POST', `${prefix}/git/commits`, { body: { message, tree, parents } });
      return payload.sha;
    },

    /**
     * Read a file blob at a ref; returns null when the path does not exist.
     *
     * Reads through the commit tree and the blob endpoint rather than the
     * contents endpoint, which returns empty content with `encoding: "none"`
     * above 1 MB. The listing is requested with `recursive=1`, so entry paths
     * are repository-absolute (`ads/state.json`, not `state.json`).
     */
    async getContent(path, ref) {
      const commitSha = /^[0-9a-f]{40}$/i.test(String(ref)) ? String(ref) : await this.getRef(ref);
      if (!commitSha) return null;
      const commit = await this.getCommit(commitSha);
      if (!commit || !commit.tree || !commit.tree.sha) {
        throw new GitHubApiError(`getContent(${path}) commit ${commitSha} has no tree`, { url: path, method: 'GET' });
      }
      const listing = await expectOk('GET', `${prefix}/git/trees/${commit.tree.sha}?recursive=1`);
      if (!listing || !Array.isArray(listing.tree)) {
        throw new GitHubApiError(`getContent(${path}) received no tree listing`, { url: path, method: 'GET' });
      }
      if (listing.truncated) {
        throw new GitHubApiError(`getContent(${path}) tree ${commit.tree.sha} exceeds one page`, {
          url: path,
          method: 'GET',
        });
      }
      const entry = listing.tree.find((candidate) => candidate.type === 'blob' && candidate.path === path);
      if (!entry) return null;
      const blob = await expectOk('GET', `${prefix}/git/blobs/${entry.sha}`);
      const content = Buffer.from(blob.content || '', blob.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      return { sha: entry.sha, path: entry.path, content };
    },

    async getPullRequest(number) {
      return expectOk('GET', `${prefix}/pulls/${number}`);
    },

    /**
     * List every file changed by a pull request, or fail closed.
     *
     * A silently truncated list would let a scope check approve a change that is
     * not actually inside the authorized files, so hitting the page cap while a
     * page is still full is an error rather than a shorter list.
     */
    async listPullRequestFiles(number) {
      const perPage = 100;
      const maxPages = 10;
      const files = [];
      for (let page = 1; page <= maxPages; page += 1) {
        const batch = await expectOk('GET', `${prefix}/pulls/${number}/files?per_page=${perPage}&page=${page}`);
        if (!Array.isArray(batch)) {
          const err = new Error(`listPullRequestFiles(${number}) returned a non-list payload`);
          err.code = 'INCOMPLETE_FILE_LISTING';
          throw err;
        }
        files.push(...batch);
        if (batch.length < perPage) return files;
        if (page === maxPages) {
          const err = new Error(
            `listPullRequestFiles(${number}) is truncated at ${maxPages * perPage} entries; refusing to evaluate scope on an incomplete list`,
          );
          err.code = 'INCOMPLETE_FILE_LISTING';
          throw err;
        }
      }
      return files;
    },

    async getFileSha(path, ref) {
      const file = await this.getContent(path, ref);
      return file ? file.sha : null;
    },
  };
}

module.exports = { DEFAULT_API_BASE, GitHubApiError, createGitHubStore };
