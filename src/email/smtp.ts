import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { createInterface, type Interface } from "node:readline";
import type { EmailMessage, EmailProvider, SendOutcome } from "./types";

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  timeoutMs?: number;
}

type Socket = net.Socket | tls.TLSSocket;
type Reply = { code: number; lines: string[]; text: string };

class SmtpFailure extends Error {
  constructor(message: string, readonly responseCode?: number, readonly code?: string) { super(message); this.name = "SmtpFailure"; }
}

function safeHeader(value: string): string { return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim(); }
function encodedHeader(value: string): string { return `=?UTF-8?B?${Buffer.from(safeHeader(value), "utf8").toString("base64")}?=`; }
function base64Lines(value: string): string { return Buffer.from(value, "utf8").toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? ""; }
function smtpAddress(value: string): string {
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value)) throw new SmtpFailure("invalid sender or recipient address");
  return value;
}

function createReader(socket: Socket): { lines: Interface; iterator: AsyncIterator<string> } {
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  return { lines, iterator: lines[Symbol.asyncIterator]() };
}

async function readReply(iterator: AsyncIterator<string>): Promise<Reply> {
  const first = await iterator.next();
  if (first.done) throw new SmtpFailure("SMTP server closed the connection unexpectedly");
  const match = /^(\d{3})([ -])(.*)$/.exec(first.value);
  if (!match) throw new SmtpFailure("SMTP server returned an invalid response");
  const code = Number(match[1]);
  const lines = [match[3]];
  let line = first.value;
  while (line[3] === "-") {
    const next = await iterator.next();
    if (next.done) throw new SmtpFailure("SMTP server closed during a multi-line response");
    line = next.value;
    const m = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!m || Number(m[1]) !== code) throw new SmtpFailure("SMTP server returned a malformed multi-line response");
    lines.push(m[3]);
    if (m[2] === " ") break;
  }
  return { code, lines, text: lines.join(" ").slice(0, 300) };
}

function assertCode(reply: Reply, accepted: number[], command: string): void {
  if (!accepted.includes(reply.code)) throw new SmtpFailure(`${command} rejected (${reply.code}${reply.text ? ` ${reply.text}` : ""})`, reply.code);
}

function write(socket: Socket, data: string): Promise<void> {
  return new Promise((resolve, reject) => socket.write(data, "utf8", (error) => error ? reject(error) : resolve()));
}

function makeMime(message: EmailMessage, messageId: string): string {
  const boundary = `averix_${randomUUID().replace(/-/g, "")}`;
  const from = `${encodedHeader(message.from.name)} <${smtpAddress(message.from.address)}>`;
  const headers = [
    `From: ${from}`,
    `To: <${smtpAddress(message.to)}>`,
    `Subject: ${encodedHeader(message.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    `X-Averix-Idempotency-Key: ${safeHeader(message.idempotencyKey)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "X-Mailer: AVERIX TECHNOLOGIES",
  ];
  if (message.replyTo) headers.push(`Reply-To: <${smtpAddress(message.replyTo)}>`);
  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(message.text),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(message.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
  return `${headers.join("\r\n")}\r\n\r\n${body}`.replace(/(^|\r\n)\./g, "$1..");
}

/** SMTP transport with mandatory TLS: implicit TLS on 465, or STARTTLS on 587. */
export class SmtpProvider implements EmailProvider {
  readonly name = "smtp";
  constructor(private readonly cfg: SmtpConfig) {}

  async send(message: EmailMessage): Promise<SendOutcome> {
    const timeout = this.cfg.timeoutMs ?? 20_000;
    let socket: Socket | null = null;
    let reader: ReturnType<typeof createReader> | null = null;
    const messageId = `<${randomUUID()}@averix.local>`;
    const secrets = [this.cfg.username, this.cfg.password, Buffer.from(this.cfg.username, "utf8").toString("base64"), Buffer.from(this.cfg.password, "utf8").toString("base64")];
    const scrub = (text: string) => {
      let result = text;
      for (const secret of secrets) if (secret) result = result.split(secret).join("[redacted]");
      return result.replace(/\b(?:password|pass|auth)\s*[:=]\s*\S+/gi, "credential=[redacted]").slice(0, 220);
    };
    try {
      const servername = net.isIP(this.cfg.host) ? undefined : this.cfg.host;
      const raw = this.cfg.secure
        ? tls.connect({ host: this.cfg.host, port: this.cfg.port, servername, minVersion: "TLSv1.2" })
        : net.connect({ host: this.cfg.host, port: this.cfg.port });
      socket = raw;
      socket.setTimeout(timeout, () => socket?.destroy(new SmtpFailure("SMTP connection timed out", undefined, "ETIMEDOUT")));
      await new Promise<void>((resolve, reject) => {
        if (this.cfg.secure) (raw as tls.TLSSocket).once("secureConnect", resolve);
        else (raw as net.Socket).once("connect", resolve);
        raw.once("error", reject);
      });
      reader = createReader(socket);
      assertCode(await readReply(reader.iterator), [220], "greeting");
      const ehlo = await this.command(socket, reader.iterator, `EHLO averix.local`, [250]);
      if (!this.cfg.secure) {
        if (!ehlo.lines.some((line) => /^STARTTLS(?:\s|$)/i.test(line))) throw new SmtpFailure("SMTP server does not advertise STARTTLS; refusing an unencrypted connection", undefined, "ETLS");
        assertCode(await this.command(socket, reader.iterator, "STARTTLS", [220]), [220], "STARTTLS");
        reader.lines.close();
        const upgraded = tls.connect({ socket: socket as net.Socket, servername, minVersion: "TLSv1.2" });
        socket = upgraded;
        socket.setTimeout(timeout, () => socket?.destroy(new SmtpFailure("SMTP connection timed out", undefined, "ETIMEDOUT")));
        await new Promise<void>((resolve, reject) => { upgraded.once("secureConnect", resolve); upgraded.once("error", reject); });
        reader = createReader(socket);
        assertCode(await this.command(socket, reader.iterator, "EHLO averix.local", [250]), [250], "EHLO after STARTTLS");
      }
      const auth = await this.command(socket, reader.iterator, "AUTH LOGIN", [334]);
      void auth;
      assertCode(await this.command(socket, reader.iterator, Buffer.from(this.cfg.username, "utf8").toString("base64"), [334]), [334], "SMTP username");
      assertCode(await this.command(socket, reader.iterator, Buffer.from(this.cfg.password, "utf8").toString("base64"), [235]), [235], "SMTP authentication");
      assertCode(await this.command(socket, reader.iterator, `MAIL FROM:<${smtpAddress(message.from.address)}>`, [250]), [250], "MAIL FROM");
      assertCode(await this.command(socket, reader.iterator, `RCPT TO:<${smtpAddress(message.to)}>`, [250, 251]), [250, 251], "RCPT TO");
      assertCode(await this.command(socket, reader.iterator, "DATA", [354]), [354], "DATA");
      await write(socket, `${makeMime(message, messageId)}\r\n.\r\n`);
      assertCode(await readReply(reader.iterator), [250], "message delivery");
      await this.command(socket, reader.iterator, "QUIT", [221]).catch(() => undefined);
      return { ok: true, messageId };
    } catch (error) {
      const e = error as Error & { responseCode?: number; code?: string };
      const responseCode = e.responseCode;
      const code = e.code ?? "";
      const reason = scrub(e.message || "SMTP transport error");
      if (responseCode === 530 || responseCode === 534 || responseCode === 535 || responseCode === 538 || responseCode === 504 || code === "EAUTH" || code === "ETLS" || code.startsWith("ERR_TLS_")) {
        return { ok: false, kind: "config", reason: `SMTP authentication or TLS configuration failed (${reason})` };
      }
      if (responseCode && responseCode >= 400 && responseCode < 500) return { ok: false, kind: "temporary", reason: `SMTP temporary rejection (${reason})` };
      if (responseCode && responseCode >= 500 && responseCode < 600) return { ok: false, kind: "permanent", reason: `SMTP rejected the message (${reason})` };
      return { ok: false, kind: "temporary", reason: `SMTP connection error (${reason})` };
    } finally {
      reader?.lines.close();
      socket?.destroy();
    }
  }

  private async command(socket: Socket, iterator: AsyncIterator<string>, command: string, expected: number[]): Promise<Reply> {
    await write(socket, `${command}\r\n`);
    const reply = await readReply(iterator);
    assertCode(reply, expected, command.split(" ")[0]);
    return reply;
  }
}
