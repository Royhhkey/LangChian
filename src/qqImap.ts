import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import fs from "node:fs/promises";
import path from "node:path";

export interface InvoiceAttachment {
  filename: string;
  filePath: string;
}

export interface InvoiceEmail {
  id: string;
  subject: string;
  from: string;
  date: Date;
  text: string;
  html?: string;
  attachments: InvoiceAttachment[];
}

/**
 * 通过 QQ 邮箱 IMAP 拉取包含“发票”的邮件，并把附件保存到本地
 *
 * 必需的环境变量：
 * - QQ_EMAIL：你的 QQ 邮箱地址，例如 123456@qq.com
 * - QQ_EMAIL_AUTH_CODE：QQ 邮箱 IMAP 授权码（不是登录密码）
 *
 * @param options.limit 最多拉取多少封匹配“发票”的邮件
 * @param options.downloadDir 附件保存目录
 */
export async function fetchInvoiceEmails(options?: {
  limit?: number;
  downloadDir?: string;
}): Promise<InvoiceEmail[]> {
  const {
    limit = 50,
    downloadDir = path.resolve(process.cwd(), "invoices"),
  } = options || {};

  const user = process.env.QQ_EMAIL;
  const pass = process.env.QQ_EMAIL_AUTH_CODE;

  if (!user || !pass) {
    throw new Error(
      "缺少 QQ_EMAIL 或 QQ_EMAIL_AUTH_CODE 环境变量，请先在 QQ 邮箱设置中开启 IMAP 并生成授权码。"
    );
  }

  await fs.mkdir(downloadDir, { recursive: true });

  const client = new ImapFlow({
    host: "imap.qq.com",
    port: 993,
    secure: true,
    auth: { user, pass },
  });

  await client.connect();

  const emails: InvoiceEmail[] = [];

  let lock;
  try {
    lock = await client.getMailboxLock("INBOX");

    // 搜索包含“发票”的邮件
    const uids = await client.search({ text: "发票" });
    const selectedUids = uids.slice(-limit); // 只取最新的 limit 封

    for await (const msg of client.fetch(selectedUids, {
      source: true,
      envelope: true,
      internalDate: true,
    })) {
      const parsed = await simpleParser(msg.source as Buffer);

      const attachments: InvoiceAttachment[] = [];
      if (parsed.attachments?.length) {
        for (const att of parsed.attachments) {
          if (!att.filename || !att.content) continue;
          const safeName = att.filename.replace(/[\\/:*?"<>|]/g, "_");
          const filePath = path.join(downloadDir, safeName);
          await fs.writeFile(filePath, att.content);
          attachments.push({ filename: safeName, filePath });
        }
      }

      emails.push({
        id: String(msg.uid),
        subject: parsed.subject || "",
        from: parsed.from?.text || "",
        date: parsed.date || msg.internalDate || new Date(),
        text: parsed.text || "",
        html: parsed.html || undefined,
        attachments,
      });
    }
  } finally {
    if (lock) {
      lock.release();
    }
    await client.logout();
  }

  return emails;
}

