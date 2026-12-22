// 能力：工作区模糊搜索（函数定义 / 文件名）。
import { getCachedJsonEntry, sendCachedJsonEntry } from '../http/json.js';
import { getGitSignature } from '../git.js';
import { getRepository } from '../repositories.js';
import { searchWorkspace } from '../search/service.js';
import { searchIndexStatus } from '../search/index.js';

export const searchRoutes = [
  {
    method: 'GET',
    pattern: /^\/api\/repositories\/([^/]+)\/search$/,
    async handler({ request, response, url, params }) {
      const repository = getRepository(params[0]);
      const q = url.searchParams.get('q') || '';
      const result = await searchWorkspace(repository, q);
      const status = searchIndexStatus(repository);
      const version = `${getGitSignature(repository.root)}:${status.status}:${status.builtAt || 0}`;
      const entry = getCachedJsonEntry(`search:${repository.id}:${q}`, version, () => result);
      sendCachedJsonEntry(request, response, 200, entry);
    },
  },
];