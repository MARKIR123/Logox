import {closeSync, fstatSync, mkdirSync, openSync, readSync, watch} from 'node:fs';
import {dirname} from 'node:path';
import {spawn, type ChildProcess, type SpawnOptions} from 'node:child_process';

// Windows PowerShell can exit before its first statement when its launching CLI exits.
// A detached Node parent keeps the shell attached until it exits. Arguments are passed
// verbatim after --, never interpolated into the relay. taskkill /T still owns the tree.
const windowsFileRelay = [
  "const {spawn} = require('node:child_process');",
  "const child = spawn(process.argv[1], process.argv.slice(2), {stdio:'inherit', windowsHide:true});",
  "child.once('error', e => { console.error(e.message); process.exitCode = 1; });",
  "child.once('exit', code => { process.exitCode = code ?? 1; });",
].join('\n');

export function spawnJob(command: string, args: readonly string[], options: SpawnOptions, files?: FileProcessOutput): ChildProcess {
  if (!files) return spawn(command, [...args], {...options, stdio: ['ignore', 'pipe', 'pipe']});
  return files.spawn(stdio => process.platform === 'win32'
    ? spawn(process.execPath, ['-e', windowsFileRelay, '--', command, ...args], {...options, detached: true, stdio})
    : spawn(command, [...args], {...options, stdio}));
}

type Receive = (chunk: Buffer, stream: 'stdout' | 'stderr') => void;

/**
 * Direct file descriptors let a service keep writing after Logox exits. The runtime reads the files only while it owns the job.
 * The two files also keep Shell's stdout and stderr separate when a foreground process finishes before promotion.
 */
export class FileProcessOutput {
  private readonly files: readonly [string, string];
  private readonly positions = [0, 0];
  constructor(logFile: string) {this.files = [logFile + '.stdout', logFile + '.stderr'];}

  spawn(start: (stdio: SpawnOptions['stdio']) => ChildProcess): ChildProcess {
    mkdirSync(dirname(this.files[0]), {recursive: true});
    const stdout = openSync(this.files[0], 'w');
    try {
      const stderr = openSync(this.files[1], 'w');
      try {return start(['ignore', stdout, stderr]);}
      finally {closeSync(stderr);}
    } finally {closeSync(stdout);}
  }

  drain(receive: Receive): void {
    this.files.forEach((path, index) => {
      let fd: number | undefined;
      try {
        fd = openSync(path, 'r');
        const end = fstatSync(fd).size;
        const chunk = Buffer.alloc(64 * 1024);
        while (this.positions[index]! < end) {
          const offset = this.positions[index]!;
          const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, end - offset), offset);
          if (!bytes) break;
          this.positions[index] = offset + bytes;
          receive(chunk.subarray(0, bytes), index ? 'stderr' : 'stdout');
        }
      } catch {/* The scratchpad may have been removed while the process was exiting. */}
      finally {if (fd !== undefined) closeSync(fd);}
    });
  }

  follow(receive: Receive): () => void {
    const watchers = this.files.flatMap(path => {
      try {
        const watcher = watch(path, {persistent: false}, () => this.drain(receive));
        watcher.on('error', () => {});
        return [watcher];
      } catch {return [];}
    });
    return () => {for (const watcher of watchers) watcher.close();};
  }
}
