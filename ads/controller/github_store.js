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
      if (status === 201) return { ok: true, sha };
      if (status === 422) return { ok: false, code: 'REF_EXISTS', status, body: payload };
      throw new GitHubApiError(`createRef(${ref}) failed with HTTP ${status}`, { status, body: payload });
    },

    async updateRef(branch, sha, { force = false } = {}) {
      const { status, payload } = await request('PATCH', `${prefix}/git/refs/heads/${branch}`, {
        body: { sha, force },
      });
      if (status === 200) return { ok: true, sha };
      if (status === 422 || status === 409) return { ok: false, code: 'CAS_CONFLICT', status, body: payload };
      throw new GitHubApiError(`updateRef(${branch}) failed with HTTP ${status}`, { status, body: payload });
    },

    async deleteRef(ref) {
      const { status, payload } = await request('DELETE', `${prefix}/git/refs/${ref.replace(/^refs\//, '')}`);
      if (status === 204 || status === 200) return { ok: true };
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

    /** Read a file blob at a ref; returns null when the path does not exist. */
    async getContent(path, ref) {
      const { status, payload } = await request(
        'GET',
        `${prefix}/contents/${path}?ref=${encodeURIComponent(ref)}`,
      );
      if (status === 404) return null;
      if (status < 200 || status >= 300) {
        throw new GitHubApiError(`getContent(${path}) failed with HTTP ${status}`, { status, body: payload });
      }
      if (Array.isArray(payload)) return null;
      const content = Buffer.from(payload.content || '', payload.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      return { sha: payload.sha, path: payload.path, content };
    },

    async getPullRequest(number) {
      return expectOk('GET', `${prefix}/pulls/${number}`);
    },

    async listPullRequestFiles(number) {
      const files = [];
      for (let page = 1; page <= 10; page += 1) {
        const batch = await expectOk('GET', `${prefix}/pulls/${number}/files?per_page=100&page=${page}`);
        files.push(...batch);
        if (batch.length < 100) break;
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
