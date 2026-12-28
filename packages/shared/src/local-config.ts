// The config file of local mode, ~/.cortex/config.json, shared by the CLI and the local server.
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/** The database of docker-compose.yml. */
export const DEFAULT_DATABASE_URL = 'postgresql://cortex:cortex_dev@127.0.0.1:5433/cortex';

export type LocalProject = {
  name: string;
  /** Absolute. */
  root: string;
  /** Off unless true: only then is anything about this project sent to Voyage. */
  embed?: boolean;
  include?: string[];
  exclude?: string[];
};

export type LocalConfig = { databaseUrl?: string; projects: LocalProject[] };

export const configDir = () => process.env.CORTEX_CONFIG_DIR || join(homedir(), '.cortex');
export const configPath = () => join(configDir(), 'config.json');

/**
 * The URL to connect to, rebuilt from its parts so that the driver reads nothing that was
 * not checked here. Local commands write and delete, so only this computer is accepted.
 */
export function localDatabaseUrl(value: string): string {
  // Never quotes the value: it holds a password.
  const refuse = (why: string): never => { throw new Error(`databaseUrl ${why}`); };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse('is not a postgres URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') refuse('is not a postgres URL');
  // Drivers disagree on where the host starts when there are two "@", and accept a list of hosts.
  const authority = value.slice(value.indexOf('//') + 2).split(/[/?#]/)[0];
  if (authority.split('@').length > 2 || authority.includes(',')) refuse('must name one host');
  if (url.search || url.hash) refuse('must not have parameters');
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
    refuse(url.hostname === '[::1]'
      ? 'must use 127.0.0.1 or localhost: the database driver cannot read an IPv6 address'
      : `points to "${url.hostname}", which is not this computer. Local commands only use 127.0.0.1 or localhost`);
  }
  const database = url.pathname.slice(1);
  if (!/^[\w.-]+$/.test(database)) refuse('must name a database');
  const user = url.username && `${url.username}${url.password && `:${url.password}`}@`;
  return `postgresql://${user}${url.hostname}:${url.port || 5432}/${database}`;
}

type Fields = Record<string, unknown>;

function object(value: unknown, field: string, known: string[]): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${field || 'The config'} must be an object`);
  // A mistyped "exclude" would otherwise index what it was meant to keep out.
  const unknown = Object.keys(value).find((key) => !known.includes(key));
  if (unknown) throw new Error(`${field && `${field}.`}${unknown} is not a known field`);
  return value as Fields;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');

function validate(value: unknown): LocalConfig {
  const config = object(value, '', ['databaseUrl', 'projects']);
  if (config.databaseUrl !== undefined) {
    if (typeof config.databaseUrl !== 'string') throw new Error('databaseUrl must be text');
    localDatabaseUrl(config.databaseUrl);
  }
  if (!Array.isArray(config.projects)) throw new Error('projects must be a list');

  const names = new Set<string>();
  config.projects.forEach((entry, i) => {
    const at = `projects[${i}]`;
    const project = object(entry, at, ['name', 'root', 'embed', 'include', 'exclude']);
    const { name, root, embed } = project;
    if (!isText(name) || name !== name.trim() || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error(`${at}.name must be text, without control characters or spaces around it`);
    }
    if (names.has(name.toLowerCase())) throw new Error(`${at}.name is used by another project`);
    names.add(name.toLowerCase());
    if (!isText(root) || !isAbsolute(root)) throw new Error(`${at}.root must be an absolute path`);
    if (embed !== undefined && typeof embed !== 'boolean') throw new Error(`${at}.embed must be true or false`);
    for (const key of ['include', 'exclude']) {
      const list = project[key];
      if (list !== undefined && !(Array.isArray(list) && list.every(isText))) {
        throw new Error(`${at}.${key} must be a list of patterns`);
      }
    }
  });
  return config as LocalConfig;
}

/** No file means no projects. Reading never writes. */
export function loadConfig(): LocalConfig {
  const file = configPath();
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { projects: [] };
    throw err;
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // The parser's message quotes the file, which holds a password.
    throw new Error(`${file} is not valid JSON`);
  }
  try {
    return validate(value);
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`);
  }
}

// A linked config is written through, so the link survives, also before its target exists.
function writeTarget(): string {
  let file = configPath();
  for (let hops = 0; hops < 10; hops++) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return file;
    file = resolve(dirname(file), readlinkSync(file));
  }
  throw new Error(`${configPath()} is a chain of links with no end`);
}

/** Replaces the file in one step, so a crash leaves the old one or the new one. */
export function saveConfig(config: LocalConfig): void {
  validate(config);
  // Modes only hold on POSIX; on Windows the home folder is private already.
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  chmodSync(configDir(), 0o700);
  const target = writeTarget();
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flush: true });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}
