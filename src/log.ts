import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import type { LogLevel } from "./config";

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

type Fields = Record<string, unknown>;

/**
 * 服务日志：控制台给人看，按日切分的 JSONL 文件给事后排查与统计 token / 耗时。
 * 按天切分而非按大小，是为了与画师一天的会话对齐，排查时按日期直接定位。
 */
export class Logger {
  private day = "";
  private out: WriteStream | null = null;

  constructor(
    private readonly dir: string,
    private readonly level: LogLevel,
    private readonly scope = "app",
    private readonly root?: Logger,
  ) {
    if (!root) mkdirSync(dir, { recursive: true });
  }

  /** 子 logger 共享同一文件句柄，只追加 scope，避免多模块各开文件导致行交错。 */
  child(scope: string): Logger {
    return new Logger(this.dir, this.level, `${this.scope}.${scope}`, this.root ?? this);
  }

  debug(msg: string, f?: Fields) {
    this.write("debug", msg, f);
  }
  info(msg: string, f?: Fields) {
    this.write("info", msg, f);
  }
  warn(msg: string, f?: Fields) {
    this.write("warn", msg, f);
  }
  error(msg: string, f?: Fields) {
    this.write("error", msg, f);
  }

  /** 关闭当前文件句柄；退出前调用，确保最后几行落盘。 */
  close(): Promise<void> {
    const s = (this.root ?? this).out;
    return new Promise((ok) => (s ? s.end(ok) : ok()));
  }

  private stream(now: Date): WriteStream {
    const host = this.root ?? this;
    const day = now.toISOString().slice(0, 10);
    if (host.day !== day || !host.out) {
      host.out?.end();
      host.out = createWriteStream(join(host.dir, `app-${day}.log`), { flags: "a" });
      host.day = day;
    }
    return host.out;
  }

  private write(lv: LogLevel, msg: string, f?: Fields) {
    if (RANK[lv] < RANK[this.level]) return;
    const now = new Date();
    const err = f?.err instanceof Error ? { err: { message: f.err.message, stack: f.err.stack } } : {};
    const line = { ts: now.toISOString(), lv, scope: this.scope, msg, ...f, ...err };
    this.stream(now).write(`${JSON.stringify(line)}\n`);
    const tail = f ? ` ${JSON.stringify({ ...f, ...err })}` : "";
    const hms = now.toLocaleTimeString("zh-CN", { hour12: false });
    const text = `${hms} ${lv.toUpperCase().padEnd(5)} [${this.scope}] ${msg}${tail}`;
    (lv === "error" ? console.error : lv === "warn" ? console.warn : console.log)(text);
  }
}
