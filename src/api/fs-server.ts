import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile, execFileSync } from 'child_process';

const PORT = 3850;
const USER_CLAUDE_DIR = path.join(os.homedir(), '.claude');

function getBaseDir(scope: string, projectPath?: string): string {
  if (scope === 'project' && projectPath) {
    return path.join(projectPath, '.claude');
  }
  return USER_CLAUDE_DIR;
}

const ALLOWED_TOP_DIRS = new Set(['agents', 'skills', 'hooks', 'commands', 'scripts', 'rules']);

function buildFileTree(dirPath: string, relativeTo: string, depth = 0): FileNode[] {
  const result: FileNode[] = [];
  if (!fs.existsSync(dirPath)) return result;

  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.claude') continue;
    const fullPath = path.join(dirPath, entry.name);
    const relPath = path.relative(relativeTo, fullPath);
    if (depth === 0 && entry.isDirectory() && !ALLOWED_TOP_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) {
      result.push({
        name: entry.name,
        path: relPath,
        type: 'directory',
        children: buildFileTree(fullPath, relativeTo, depth + 1),
      });
    } else {
      if (depth === 0) continue;
      result.push({
        name: entry.name,
        path: relPath,
        type: 'file',
      });
    }
  }
  return result.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

interface FileNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: FileNode[];
}

function parseQuery(url: string): Record<string, string> {
  const qIndex = url.indexOf('?');
  if (qIndex === -1) return {};
  const query: Record<string, string> = {};
  const params = url.slice(qIndex + 1).split('&');
  for (const param of params) {
    const [k, v] = param.split('=');
    if (k) query[decodeURIComponent(k)] = decodeURIComponent(v ?? '');
  }
  return query;
}

function getPathname(url: string): string {
  const qIndex = url.indexOf('?');
  return qIndex === -1 ? url : url.slice(0, qIndex);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function setCors(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function sendError(res: http.ServerResponse, msg: string, status = 500): void {
  sendJson(res, { error: msg }, status);
}

// ---------------------------------------------------------------------------
// 프로젝트 목록 = Claude Code 프로젝트(~/.claude.json) ∪ memory-bank 대화 색인
//
// 예전에는 memory-bank DB 만 동기(execSync, 5초 제한)로 조회했다. DB 가 커지면(실측 10GB·46만 행)
// cwd 집계가 10초를 넘어 제한에 걸렸고, 실패를 빈 목록으로 돌려줘 화면에는 "No projects found" 만
// 떴다. 그동안 서버 전체도 멈췄다. 지금은:
//   1) ~/.claude.json 의 projects 키(Claude Code 가 연 폴더의 정확한 경로)를 즉시 돌려준다.
//   2) memory-bank 집계는 비동기로 한 번 돌려 캐시하고, 5분이 지나면 다음 요청 때 뒤에서 갱신한다.
//   3) 상태(loading/error/missing)를 응답에 실어 화면이 이유를 보여주게 한다 — 실패를 빈 목록으로 숨기지 않는다.
// ---------------------------------------------------------------------------
type MemoryBankStatus = 'idle' | 'loading' | 'ready' | 'error' | 'missing';
interface MbRow { project: string; lastAccessed: string | null; exchangeCount: number }
interface ProjectOut {
  cwd: string;
  project: string;
  lastAccessed: string | null;
  exchangeCount: number | null;
  sources: Array<'claude' | 'memory-bank'>;
}

const MEMORY_BANK_DB = path.join(os.homedir(), '.config', 'superpowers', 'conversation-index', 'db.sqlite');
const MB_QUERY =
  "SELECT cwd, project, MAX(timestamp) AS last_accessed, COUNT(*) AS exchange_count " +
  "FROM exchanges WHERE cwd IS NOT NULL AND cwd != '' GROUP BY cwd";
const MB_TIMEOUT_MS = 120_000;
const MB_TTL_MS = 5 * 60_000;
// 실행 중 임시 폴더는 프로젝트가 아니다(스크래치패드·mktemp 산출물이 최근 목록을 덮는다).
const EPHEMERAL_PREFIXES = ['/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/'];

let mbState: { status: MemoryBankStatus; rows: Map<string, MbRow>; updatedAt?: number; error?: string } = {
  status: 'idle',
  rows: new Map(),
};
let mbInflight: Promise<void> | null = null;

function refreshMemoryBank(): Promise<void> {
  if (mbInflight) return mbInflight;
  if (!fs.existsSync(MEMORY_BANK_DB)) {
    mbState = { status: 'missing', rows: new Map() };
    return Promise.resolve();
  }
  // 갱신 중에도 이전 결과는 계속 쓴다 — 상태만 loading 으로 알린다.
  mbState = { ...mbState, status: 'loading', error: undefined };
  mbInflight = new Promise<void>((resolve) => {
    execFile(
      'sqlite3',
      ['-readonly', '-json', MEMORY_BANK_DB, MB_QUERY],
      { encoding: 'utf-8', timeout: MB_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          const reason = err.killed ? `sqlite3 timed out after ${MB_TIMEOUT_MS / 1000}s` : err.message.split('\n')[0];
          mbState = { ...mbState, status: 'error', error: reason.slice(0, 300) };
        } else {
          try {
            const parsed = JSON.parse(stdout.trim() || '[]') as Array<{
              cwd: string;
              project: string;
              last_accessed: string | null;
              exchange_count: number;
            }>;
            const rows = new Map<string, MbRow>();
            for (const r of parsed) {
              if (typeof r.cwd !== 'string' || !r.cwd) continue;
              rows.set(r.cwd, { project: r.project, lastAccessed: r.last_accessed, exchangeCount: r.exchange_count });
            }
            mbState = { status: 'ready', rows, updatedAt: Date.now() };
          } catch (e) {
            mbState = { ...mbState, status: 'error', error: `failed to parse sqlite3 output: ${e instanceof Error ? e.message : e}` };
          }
        }
        mbInflight = null;
        resolve();
      }
    );
  });
  return mbInflight;
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Claude Code 는 USER_CLAUDE_DIR/projects 아래에 경로의 영숫자·'-' 외 문자를 '-' 로 바꾼 폴더를 만든다.
function claudeTranscriptDir(projectPath: string): string {
  return path.join(USER_CLAUDE_DIR, 'projects', projectPath.replace(/[^A-Za-z0-9-]/g, '-'));
}

function transcriptLastModified(projectPath: string): string | null {
  const dir = claudeTranscriptDir(projectPath);
  let latest = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const m = fs.statSync(path.join(dir, name)).mtimeMs;
      if (m > latest) latest = m;
    }
  } catch {
    return null;
  }
  return latest > 0 ? new Date(latest).toISOString() : null;
}

function readClaudeProjectPaths(): { paths: string[]; error?: string } {
  const configPath = path.join(os.homedir(), '.claude.json');
  if (!fs.existsSync(configPath)) return { paths: [] };
  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { projects?: Record<string, unknown> };
    const projects = data && typeof data.projects === 'object' && data.projects ? data.projects : {};
    return { paths: Object.keys(projects) };
  } catch (e) {
    return { paths: [], error: `failed to read .claude.json: ${e instanceof Error ? e.message : e}` };
  }
}

function isListableProject(p: string): boolean {
  if (!path.isAbsolute(p) || p === os.homedir()) return false; // 홈 폴더의 .claude 는 user scope 와 같다
  // 임시 폴더 자신('/private/tmp')과 그 아래를 모두 제외한다
  if (EPHEMERAL_PREFIXES.some((prefix) => p.startsWith(prefix) || p === prefix.slice(0, -1))) return false;
  return isDirectory(p);
}

function buildProjectList() {
  const claude = readClaudeProjectPaths();
  const merged = new Map<string, ProjectOut>();

  for (const cwd of claude.paths) {
    if (!isListableProject(cwd)) continue;
    merged.set(cwd, {
      cwd,
      project: path.basename(cwd),
      lastAccessed: transcriptLastModified(cwd),
      exchangeCount: null,
      sources: ['claude'],
    });
  }

  for (const [cwd, row] of mbState.rows) {
    const existing = merged.get(cwd);
    if (existing) {
      existing.exchangeCount = row.exchangeCount;
      if (row.lastAccessed && (!existing.lastAccessed || row.lastAccessed > existing.lastAccessed)) {
        existing.lastAccessed = row.lastAccessed;
      }
      existing.sources.push('memory-bank');
    } else if (isListableProject(cwd)) {
      merged.set(cwd, {
        cwd,
        project: row.project,
        lastAccessed: row.lastAccessed,
        exchangeCount: row.exchangeCount,
        sources: ['memory-bank'],
      });
    }
  }

  // 최근 사용 순. 시각을 모르는 항목은 뒤로, 같으면 경로순.
  const projects = [...merged.values()].sort((a, b) => {
    if (a.lastAccessed && b.lastAccessed && a.lastAccessed !== b.lastAccessed) {
      return a.lastAccessed < b.lastAccessed ? 1 : -1;
    }
    if (a.lastAccessed && !b.lastAccessed) return -1;
    if (!a.lastAccessed && b.lastAccessed) return 1;
    return a.cwd.localeCompare(b.cwd);
  });

  return {
    projects,
    sources: {
      claude: { count: claude.paths.length, ...(claude.error ? { error: claude.error } : {}) },
      memoryBank: {
        status: mbState.status,
        count: mbState.rows.size,
        ...(mbState.updatedAt ? { updatedAt: new Date(mbState.updatedAt).toISOString() } : {}),
        ...(mbState.error ? { error: mbState.error } : {}),
      },
    },
  };
}

const server = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = req.url ?? '/';
  const pathname = getPathname(url);
  const query = parseQuery(url);

  try {
    // GET /api/tree
    if (req.method === 'GET' && pathname === '/api/tree') {
      const scope = query.scope ?? 'user';
      const projectPath = query.projectPath;
      const baseDir = getBaseDir(scope, projectPath);
      const tree = buildFileTree(baseDir, baseDir);
      sendJson(res, { baseDir, tree });
      return;
    }

    // GET /api/file
    if (req.method === 'GET' && pathname === '/api/file') {
      const filePath = query.path;
      if (!filePath) {
        sendError(res, 'path is required', 400);
        return;
      }
      const fullPath = filePath.startsWith('~')
        ? path.join(os.homedir(), filePath.slice(1))
        : filePath.startsWith('/') ? filePath : path.join(USER_CLAUDE_DIR, filePath);
      if (!fs.existsSync(fullPath)) {
        sendError(res, 'File not found', 404);
        return;
      }
      const content = fs.readFileSync(fullPath, 'utf-8');
      sendJson(res, { path: fullPath, content });
      return;
    }

    // PUT /api/file
    if (req.method === 'PUT' && pathname === '/api/file') {
      const body = await readBody(req);
      const { path: filePath, content } = JSON.parse(body) as { path: string; content: string };
      if (!filePath) {
        sendError(res, 'path is required', 400);
        return;
      }
      const fullPath = filePath.startsWith('~')
        ? path.join(os.homedir(), filePath.slice(1))
        : filePath.startsWith('/') ? filePath : path.join(USER_CLAUDE_DIR, filePath);
      const dir = path.dirname(fullPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf-8');
      sendJson(res, { success: true, path: fullPath });
      return;
    }

    // GET /api/settings
    if (req.method === 'GET' && pathname === '/api/settings') {
      const scope = query.scope ?? 'user';
      const projectPath = query.projectPath;
      const baseDir = getBaseDir(scope, projectPath);
      const settingsPath = path.join(baseDir, 'settings.json');
      if (!fs.existsSync(settingsPath)) {
        sendJson(res, { settings: {} });
        return;
      }
      const raw = fs.readFileSync(settingsPath, 'utf-8');
      const settings = JSON.parse(raw) as unknown;
      sendJson(res, { settings, path: settingsPath });
      return;
    }

    // PUT /api/settings
    if (req.method === 'PUT' && pathname === '/api/settings') {
      const body = await readBody(req);
      const { scope, projectPath, settings } = JSON.parse(body) as {
        scope: string;
        projectPath?: string;
        settings: unknown;
      };
      const baseDir = getBaseDir(scope, projectPath);
      const settingsPath = path.join(baseDir, 'settings.json');
      if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf-8');
      sendJson(res, { success: true, path: settingsPath });
      return;
    }

    // GET /api/diff
    if (req.method === 'GET' && pathname === '/api/diff') {
      const filePath = query.path;
      if (!filePath) {
        sendError(res, 'path is required', 400);
        return;
      }
      try {
        const fullPath = filePath.startsWith('/') ? filePath : path.join(USER_CLAUDE_DIR, filePath);
        const cwd = path.dirname(fullPath);
        const diff = execFileSync('git', ['diff', 'HEAD', '--', fullPath], {
          cwd,
          encoding: 'utf-8',
        });
        sendJson(res, { diff: diff.trim(), hasChanges: diff.trim().length > 0 });
      } catch {
        sendJson(res, { diff: '', hasChanges: false });
      }
      return;
    }

    // GET /api/hooks/available
    if (req.method === 'GET' && pathname === '/api/hooks/available') {
      const hooksDir = path.join(USER_CLAUDE_DIR, 'hooks');
      const files: string[] = [];
      if (fs.existsSync(hooksDir)) {
        const entries = fs.readdirSync(hooksDir);
        for (const f of entries) {
          if (f.endsWith('.sh') || f.endsWith('.js') || f.endsWith('.ts')) {
            files.push(path.join(hooksDir, f));
          }
        }
      }
      sendJson(res, { hooks: files });
      return;
    }

    // GET /api/pipeline-items - agents, skills, commands available for pipeline
    if (req.method === 'GET' && pathname === '/api/pipeline-items') {
      const scope = query.scope ?? 'user';
      const projectPath = query.projectPath;
      const baseDir = getBaseDir(scope, projectPath);

      interface PipelineItemServer {
        id: string;
        itemType: string;
        name: string;
        filePath: string;
        description?: string;
      }

      const items: PipelineItemServer[] = [];

      // Collect agents (.md files in agents/)
      const agentsDir = path.join(baseDir, 'agents');
      if (fs.existsSync(agentsDir)) {
        const entries = fs.readdirSync(agentsDir);
        for (const f of entries) {
          if (f.endsWith('.md')) {
            const fullPath = path.join(agentsDir, f);
            const content = fs.readFileSync(fullPath, 'utf-8');
            const firstLine = content.split('\n').find((l) => l.startsWith('#'));
            items.push({
              id: `agent-${f}`,
              itemType: 'agent',
              name: f.replace('.md', ''),
              filePath: fullPath,
              description: firstLine ? firstLine.replace(/^#+\s*/, '') : undefined,
            });
          }
        }
      }

      // Collect skills (SKILL.md files in skills/*/)
      const skillsDir = path.join(baseDir, 'skills');
      if (fs.existsSync(skillsDir)) {
        const skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true });
        for (const d of skillDirs) {
          if (d.isDirectory()) {
            const skillFile = path.join(skillsDir, d.name, 'SKILL.md');
            if (fs.existsSync(skillFile)) {
              const content = fs.readFileSync(skillFile, 'utf-8');
              const firstLine = content.split('\n').find((l) => l.startsWith('#'));
              items.push({
                id: `skill-${d.name}`,
                itemType: 'skill',
                name: d.name,
                filePath: skillFile,
                description: firstLine ? firstLine.replace(/^#+\s*/, '') : undefined,
              });
            }
          }
        }
      }

      // Collect commands (.md files in commands/)
      const commandsDir = path.join(baseDir, 'commands');
      if (fs.existsSync(commandsDir)) {
        const entries = fs.readdirSync(commandsDir);
        for (const f of entries) {
          if (f.endsWith('.md')) {
            const fullPath = path.join(commandsDir, f);
            const content = fs.readFileSync(fullPath, 'utf-8');
            const firstLine = content.split('\n').find((l) => l.startsWith('#'));
            items.push({
              id: `command-${f}`,
              itemType: 'command',
              name: f.replace('.md', ''),
              filePath: fullPath,
              description: firstLine ? firstLine.replace(/^#+\s*/, '') : undefined,
            });
          }
        }
      }

      sendJson(res, { items });
      return;
    }

    // GET /api/projects - Claude Code 프로젝트 목록(즉시) + memory-bank 통계(뒤에서 캐시)
    if (req.method === 'GET' && pathname === '/api/projects') {
      const stale = !mbState.updatedAt || Date.now() - mbState.updatedAt > MB_TTL_MS;
      if (mbState.status !== 'missing' && stale) void refreshMemoryBank();
      sendJson(res, buildProjectList());
      return;
    }

    sendError(res, 'Not found', 404);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Internal error';
    sendError(res, msg, 500);
  }
});

server.listen(PORT, () => {
  console.log(`fs-server running on http://localhost:${PORT}`);
  // 첫 드롭다운을 열기 전에 memory-bank 집계를 미리 시작해 둔다(비동기 — 요청 처리를 막지 않는다).
  void refreshMemoryBank();
});
