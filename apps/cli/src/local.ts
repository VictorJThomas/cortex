// add, remove, sync, status, pack, why and verdict for the folders listed in
// ~/.cortex/config.json. The config says which projects exist; their rows are made to match it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import {
  configDir, configPath, loadConfig, saveConfig, type LocalProject,
} from '@cortex/shared/local-config';
import { hasDotGit, listFiles, listPaths } from '@cortex/indexer';
import {
  ensureSource, open, rowsOf, syncProject, viewOf, withConfigLock, type Local,
} from '@cortex/local';

const SHOWN_PER_REASON = 5;
type Scope = import('@cortex/db').Scope;

export async function withDatabase<T>(run: (local: Local) => Promise<T>): Promise<T> {
  const local = await open();
  try {
    return await run(local);
  } finally {
    await local.t.db.$client.end();
  }
}

// As much of a path as exists, in its real spelling.
function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(realPath(parent), path.basename(file));
  }
}

/** One spelling for one folder, also when it does not exist any more. */
function folderKey(root: string): string {
  const real = realPath(path.resolve(root));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

const isWithin = (folder: string, parent: string) => {
  const relative = path.relative(folderKey(parent), folderKey(folder));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

// Folders that would index far more than a project.
function tooWide(root: string): string | null {
  if (path.dirname(root) === root) return 'is a whole drive or file system';
  if (folderKey(root) === folderKey(os.homedir())) return 'is your home folder';
  if (isWithin(configDir(), root)) return 'holds the config folder';
  return null;
}

async function add(folder: string, options: { name?: string; include: string[]; exclude: string[] }) {
  loadConfig();
  // pnpm runs scripts from the repository root and keeps the caller's folder here.
  const given = path.resolve(process.env.INIT_CWD ?? process.cwd(), folder);
  const stat = fs.statSync(given, { throwIfNoEntry: false });
  if (!stat) throw new Error(`${given} does not exist`);
  if (!stat.isDirectory()) throw new Error(`${given} is not a folder`);
  const root = fs.realpathSync.native(given);
  const wide = tooWide(root);
  if (wide) throw new Error(`${root} ${wide}. Add the folder of one project instead`);
  const project: LocalProject = {
    name: options.name ?? path.basename(root),
    root,
    ...(options.include.length > 0 && { include: options.include }),
    ...(options.exclude.length > 0 && { exclude: options.exclude }),
  };
  const { files } = await listPaths(root, project);

  await withDatabase((local) => withConfigLock(local, async () => {
    const config = loadConfig();
    const sameName = config.projects.find((p) => p.name.toLowerCase() === project.name.toLowerCase());
    if (sameName) throw new Error(`There is already a project named "${sameName.name}". Choose another with --name`);
    const sameRoot = config.projects.find((p) => folderKey(p.root) === folderKey(root));
    if (sameRoot) throw new Error(`${root} is already added, as "${sameRoot.name}"`);
    // Its row would be taken over, with everything that hangs off it.
    const orphan = (await rowsOf(local)).find((r) => r.name?.toLowerCase() === project.name.toLowerCase());
    if (orphan) {
      throw new Error(`"${orphan.name}" is still indexed but no longer in the config. Delete it with: cortex remove "${orphan.name}"`);
    }

    saveConfig({ ...config, projects: [...config.projects, project] });
    await ensureSource(local, project);
  }));

  const tokens = Math.ceil(files.reduce((sum, file) => sum + file.size, 0) / 3);
  console.log(`Added "${project.name}": ${files.length} ${files.length === 1 ? 'file' : 'files'}, about ${tokens} tokens.`);
  if (!hasDotGit(root)) {
    console.log('This is not a git repository, so .gitignore rules do not apply: only dependency, build and dot folders are left out.');
  }
  console.log(`Embeddings are off: nothing leaves this computer. To turn them on, set "embed": true for this project in
${configPath()}
Then the text of its indexed files, and what you search for in it, is sent to Voyage AI, a paid API (needs VOYAGE_API_KEY).`);
  console.log(`Index it with: cortex sync "${project.name}"`);
}

function selectProjects(projects: LocalProject[], name?: string) {
  if (name === undefined) return projects;
  const found = projects.filter((p) => p.name === name);
  if (found.length === 0) {
    throw new Error(`No project named "${name}". Known: ${projects.map((p) => p.name).join(', ') || 'none'}`);
  }
  return found;
}

async function sync(name: string | undefined, options: { full?: boolean }) {
  const projects = selectProjects(loadConfig().projects, name);
  if (projects.length === 0) return console.log('No projects yet. Add one with: cortex add <folder>');

  await withDatabase(async (local) => {
    const { safeErrorMessage } = await import('@cortex/indexer/sync');
    // One after another: a failure of one says nothing about the next.
    for (const { name: projectName } of projects) {
      const started = Date.now();
      try {
        const synced = await syncProject(local, projectName, {
          full: options.full,
          onStart: (project) => {
            if (project.embed === true) console.log(`${project.name}: embeddings are on, new or changed text is sent to Voyage`);
          },
        });
        if (!synced) {
          console.log(`${projectName}: no longer in the config, so it was skipped`);
          continue;
        }
        const { project, result } = synced;
        if (result.status === 'busy') {
          console.log(`${project.name}: busy: another sync of it is running, so nothing was done`);
          continue;
        }
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        console.log(`${project.name}: ${result.added} added, ${result.updated} updated, ${result.removed} removed, `
          + `${result.unchanged} unchanged (${seconds} s)`);
        if (result.embedError) {
          process.exitCode = 1;
          console.error(`${project.name}: the text is indexed, but embedding failed: ${result.embedError}`);
        }
      } catch (err) {
        process.exitCode = 1;
        console.error(`${projectName}: failed: ${safeErrorMessage(err)}`);
      }
    }
  });
}

function age(date: Date): string {
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86_400)} days`;
}

// Nothing stores what a sync skipped, so the folder is read again: this describes it as it is now.
async function printSkipped(project: LocalProject) {
  let skipped: { path: string; reason: string }[];
  try {
    ({ skipped } = await listFiles(project.root, project));
  } catch (err) {
    console.log(`  folder cannot be read: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
    return;
  }
  console.log(`  skipped: ${skipped.length}`);
  const byReason = new Map<string, string[]>();
  for (const { path: file, reason } of skipped) byReason.set(reason, [...byReason.get(reason) ?? [], file]);
  for (const [reason, files] of byReason) {
    const more = files.length > SHOWN_PER_REASON ? `, and ${files.length - SHOWN_PER_REASON} more` : '';
    console.log(`    ${reason} (${files.length}): ${files.slice(0, SHOWN_PER_REASON).join(', ')}${more}`);
  }
}

async function status() {
  const { projects } = loadConfig();
  const { EMBED_MODEL } = await import('@cortex/shared/voyage-models');
  await withDatabase(async (local) => {
    const { t } = local;
    const rows = await rowsOf(local);
    if (projects.length === 0) console.log('No projects yet. Add one with: cortex add <folder>');

    for (const project of projects) {
      console.log(`${project.name}\n  ${project.root}`);
      const row = rows.find((r) => r.name === project.name);
      if (row) {
        const [counts] = await t.db.execute<{ files: number; chunks: number; bare: number }>(t.sql`
          select
            (select count(*) from documents where repository_id = ${row.id})::int as files,
            count(*)::int as chunks,
            -- A vector of another model is not searched, so it counts as missing.
            (count(*) filter (where embedding is null or embed_model is distinct from ${EMBED_MODEL}))::int as bare
          from chunks where repository_id = ${row.id}`);
        console.log(`  ${counts.files} files, ${counts.chunks} chunks, ${counts.bare} without a vector, `
          + `embeddings ${project.embed === true ? 'on' : 'off'}`);
      }
      console.log(row?.lastSyncedAt ? `  synced ${age(row.lastSyncedAt)} ago` : '  never synced');
      if (row?.lastError) console.log(`  last error: ${row.lastError}`);
      await printSkipped(project);
    }

    for (const row of rows.filter((r) => !projects.some((p) => p.name === r.name))) {
      console.log(`${row.name}: still indexed but no longer in the config. Delete it with: cortex remove "${row.name}"`);
    }
  });
}

async function confirm(question: string) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await terminal.question(`${question} [y/N] `)).trim());
  } finally {
    terminal.close();
  }
}

// Packs have no foreign key to a source. One that names it holds its paths.
function packsNaming({ t, workspaceId }: Local, sourceId: string) {
  const mentions = `%${sourceId}%`;
  return t.and(
    t.eq(t.contextPacks.workspaceId, workspaceId),
    t.sql`(${t.contextPacks.scope}::text like ${mentions} or ${t.contextPacks.items}::text like ${mentions}
      or ${t.contextPacks.excluded}::text like ${mentions})`,
  );
}

async function describeRemoval(local: Local, name: string, sourceId: string | undefined) {
  if (!sourceId) return `Removing "${name}" deletes its config entry. Its folder is not touched.`;
  const { t } = local;
  const [counts] = await t.db.execute<{ files: number; conversations: number; datasets: number; runs: number }>(t.sql`
    select
      (select count(*) from documents where repository_id = ${sourceId})::int as files,
      (select count(*) from conversations where repository_id = ${sourceId})::int as conversations,
      (select count(*) from eval_datasets where repository_id = ${sourceId})::int as datasets,
      (select count(*) from eval_runs r join eval_datasets d on d.id = r.dataset_id
        where d.repository_id = ${sourceId})::int as runs`);
  const packs = await t.db.select({ id: t.contextPacks.id }).from(t.contextPacks).where(packsNaming(local, sourceId));
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const also = ([
    [counts.conversations, 'conversation'], [counts.datasets, 'evaluation dataset'],
    [counts.runs, 'evaluation run'], [packs.length, 'context pack'],
  ] as const).filter(([n]) => n > 0).map(([n, one]) => count(n, one));
  return `Removing "${name}" deletes its index and history: ${[count(counts.files, 'indexed file'), ...also].join(', ')}. `
    + 'Its folder is not touched.';
}

/** The config entry and the row of a name, either of which may be missing. */
async function findRemovable(local: Local, name: string) {
  const config = loadConfig();
  const row = (await rowsOf(local)).find((r) => r.name === name);
  const rest = config.projects.filter((p) => p.name !== name);
  if (!row && rest.length === config.projects.length) throw new Error(`No project named "${name}"`);
  return { config, row, rest };
}

async function remove(name: string, options: { yes?: boolean }) {
  loadConfig();
  await withDatabase(async (local) => {
    const { t } = local;
    if (!options.yes) {
      const { row } = await findRemovable(local, name);
      const question = await describeRemoval(local, name, row?.id);
      if (!process.stdin.isTTY) throw new Error(`${question} Run again with --yes`);
      if (!await confirm(`${question} Delete?`)) return console.log('Nothing removed.');
    }

    await withConfigLock(local, async () => {
      const { config, row, rest } = await findRemovable(local, name);
      const { lockSource } = await import('@cortex/indexer/sync');
      // Held to the end, so that no sync starts on rows that are going.
      const lock = row && await lockSource(row.id);
      if (lock === null) throw new Error(`A sync of "${name}" is running. Try again when it ends`);
      try {
        // The config first: if the rows then stay, no sync reads them and status reports them.
        if (rest.length < config.projects.length) saveConfig({ ...config, projects: rest });
        if (row) {
          await t.db.transaction(async (tx) => {
            // Everything else hangs off the source and goes with it. It goes first: this waits
            // for a pack that is being logged, so that the next statement sees it.
            await tx.delete(t.repositories).where(t.eq(t.repositories.id, row.id));
            await tx.delete(t.contextPacks).where(packsNaming(local, row.id));
          });
        }
      } finally {
        await lock?.release();
      }
    });
    console.log(`Removed "${name}".`);
  });
}

type PackOptions = { project: string[]; budget?: string; strategy?: string; json?: boolean };

// Stdout is the pack and nothing else, so log lines go to stderr. No sync runs first: the pack
// says how old the index is.
async function pack(task: string, options: PackOptions) {
  process.env.LOG_STDERR = '1';
  loadConfig();
  await withDatabase(async (local) => {
    // What the config allows now: no sync runs here, so the index may be behind it.
    const view = await viewOf(local, options.project);
    if (view.configured.length === 0) throw new Error('No projects yet. Add one with: cortex add <folder>');
    const unknown = options.project.find((name) => !view.configured.includes(name));
    if (unknown !== undefined) {
      throw new Error(`No project named "${unknown}". Known: ${[...view.configured].sort().join(', ')}`);
    }
    const { buildPack, visible } = await import('@cortex/context');
    const built = await buildPack(view.scope, {
      task,
      projects: options.project.length > 0 ? view.names : undefined,
      notes: view.notes,
      path: view.path,
      current: view.current,
      strategy: options.strategy,
      budgetTokens: options.budget === undefined ? undefined : Number(options.budget),
    });
    // A terminal obeys what a file holds; a pipe gets the text as it is. In JSON the escapes
    // parse back to the same characters.
    const out = options.json ? JSON.stringify(built) : built.text;
    process.stdout.write(`${process.stdout.isTTY ? visible(out) : out}\n`);
  });
}

/** A scope that reads no source: enough for the packs, which belong to the workspace. */
async function withPacks(run: (context: typeof import('@cortex/context'), scope: Scope) => Promise<void>) {
  process.env.LOG_STDERR = '1';
  loadConfig();
  await withDatabase(async ({ t, workspaceId }) => {
    const scope = await t.resolveScope({ mode: 'local', workspaceId, sourceIds: [] });
    await run(await import('@cortex/context'), scope!);
  });
}

const why = (id: string) => withPacks(async ({ findPack, renderWhy }, scope) => {
  console.log(renderWhy(await findPack(scope, id)));
});

const verdict = (id: string, value: string) => withPacks(async ({ setVerdict }, scope) => {
  console.log(`Pack ${await setVerdict(scope, id, value)}: ${value}`);
});

const collect = (value: string, list: string[]) => [...list, value];

/** A mistake in the input or a database that is off needs its message, not a stack. */
export const reporting = <A extends unknown[]>(run: (...args: A) => Promise<unknown>) => async (...args: A) => {
  try {
    await run(...args);
  } catch (err) {
    const { message, cause } = err as Error;
    // A failed query's own message is its SQL and parameters.
    console.error(message.startsWith('Failed query') ? (cause as Error | undefined)?.message ?? 'A database query failed' : message);
    process.exitCode = 1;
  }
};

export function registerLocalCommands(program: Command) {
  program.command('add <folder>')
    .description('Add a local folder as a project')
    .option('--name <name>', 'project name (default: the folder name)')
    .option('--include <glob>', 'also index these files that git ignores (repeatable)', collect, [])
    .option('--exclude <glob>', 'never index these files (repeatable)', collect, [])
    .action(reporting(add));
  program.command('remove <name>')
    .description('Delete the index of a local project, not its files')
    .option('-y, --yes', 'do not ask')
    .action(reporting(remove));
  program.command('sync [name]')
    .description('Index what changed in local projects')
    .option('--full', 'read every file again')
    .action(reporting(sync));
  program.command('status')
    .description('Show local projects: counts, age, errors and skipped files')
    .action(reporting(status));
  program.command('pack <task>')
    .description('Print what your projects hold that matters for a task. To keep stdout to the pack alone, '
      + 'run: pnpm -s cortex pack <task> (pnpm prints a header without -s)')
    .option('-p, --project <name>', 'search this project only (repeatable)', collect, [])
    .option('--budget <tokens>', 'size of the pack (default 6000, at most 15000)')
    .option('--strategy <name>', 'how to choose (default reuse, the only one so far)')
    .option('--json', 'print the pack as JSON')
    .action(reporting(pack));
  program.command('why <pack>')
    .description('Explain what a pack included and left out, and why')
    .action(reporting(why));
  program.command('verdict <pack> <verdict>')
    .description('Say whether a pack was good or bad')
    .action(reporting(verdict));
}
