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
  /** 最多拉取多少封匹配“发票”的邮件 */
  limit?: number;
  /** 只拉取这个日期之后收到的邮件（基于接收时间过滤） */
  since?: Date;
  /** 附件与下载文件的保存目录 */
  downloadDir?: string;
}): Promise<InvoiceEmail[]> {
  const {
    limit = 50,
    since,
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

    // 搜索包含“发票”的邮件（QQ 邮箱的 text 搜索会同时匹配主题和正文），并按需要限定时间范围
    const searchQuery: any = { text: "发票" };
    if (since) {
      searchQuery.since = since;
    }

    const searchResult = await client.search(searchQuery);
    const uids = Array.isArray(searchResult) ? searchResult : [];
    const selectedUids = uids.slice(-limit); // 只取最新的 limit 封

    for await (const msg of client.fetch(selectedUids, {
      source: true,
      envelope: true,
      internalDate: true,
    })) {
      const parsed = await simpleParser(msg.source as Buffer);

      const attachments: InvoiceAttachment[] = [];

      // 1）先保存真正的邮件附件（但跳过图片类附件，避免下载邮件中的图片）
      if (parsed.attachments?.length) {
        for (const att of parsed.attachments) {
          if (!att.filename || !att.content) continue;

          const contentType =
            (att as any).contentType?.toLowerCase?.() || "";
          const lowerName = att.filename.toLowerCase();

          // 不保存图片附件，只保留非图片类（例如 PDF、压缩包等）
          if (
            contentType.startsWith("image/") ||
            lowerName.endsWith(".png") ||
            lowerName.endsWith(".jpg") ||
            lowerName.endsWith(".jpeg") ||
            lowerName.endsWith(".gif") ||
            lowerName.endsWith(".webp")
          ) {
            continue;
          }

          const safeName = att.filename.replace(/[\\/:*?"<>|]/g, "_");
          const filePath = path.join(downloadDir, safeName);
          await fs.writeFile(filePath, att.content);
          attachments.push({ filename: safeName, filePath });
        }
      }

      // 2）如果正文 / HTML 里提到了“发票”，再尝试根据内容里的链接下载发票文件
      const combinedContent = `${parsed.subject || ""}\n${parsed.text || ""}\n${
        parsed.html || ""
      }`;
      if (combinedContent.includes("发票")) {
        const urlRegex = /https?:\/\/[^\s"'<>]+/g;
        const urls = new Set<string>();
        let match: RegExpExecArray | null;
        while ((match = urlRegex.exec(combinedContent)) !== null) {
          urls.add(match[0]);
        }

        let linkIndex = 0;
        for (const url of urls) {
          try {
            const res = await fetch(url);
            if (!res.ok) continue;

            const arrayBuffer = await res.arrayBuffer();
            const buf = Buffer.from(arrayBuffer);
            const contentType = res.headers.get("content-type") || "";

            // 如果是发票预览 HTML 页面，再从里面继续挖 PDF 链接
            if (contentType.includes("text/html")) {
              const html = buf.toString("utf8");

              const pdfRegex = /https?:\/\/[^\s"'<>]+\.pdf\b/gi;
              const pdfUrls = new Set<string>();
              let m: RegExpExecArray | null;
              while ((m = pdfRegex.exec(html)) !== null) {
                pdfUrls.add(m[0]);
              }

              const bwRegex =
                /https?:\/\/[^\s"'<>]+download(?:Pdf|PDF)[^\s"'<>]*/gi;
              while ((m = bwRegex.exec(html)) !== null) {
                pdfUrls.add(m[0]);
              }

              for (const pdfUrl of pdfUrls) {
                try {
                  const pdfRes = await fetch(pdfUrl);
                  if (!pdfRes.ok) continue;

                  const pdfBuf = Buffer.from(
                    await pdfRes.arrayBuffer()
                  );
                  const rawName = `invoice_link_${msg.uid}_${linkIndex}.pdf`;
                  const safeName = rawName.replace(/[\\/:*?"<>|]/g, "_");
                  const filePath = path.join(downloadDir, safeName);

                  await fs.writeFile(filePath, pdfBuf);
                  attachments.push({ filename: safeName, filePath });

                  linkIndex += 1;
                } catch {
                  // 单个 PDF 链接失败忽略
                }
              }

              continue;
            }

            // 普通文件（直接就是 PDF / 其他文件等；这里也会跳过图片）
            let ext = "";
            if (contentType.includes("pdf")) {
              ext = ".pdf";
            } else if (contentType.includes("png")) {
              ext = ".png";
            } else if (
              contentType.includes("jpeg") ||
              contentType.includes("jpg")
            ) {
              ext = ".jpg";
            } else {
              try {
                const u = new URL(url);
                const pathExt = path.extname(u.pathname);
                if (pathExt && pathExt.length <= 10) {
                  ext = pathExt;
                }
              } catch {
                // ignore URL parse error
              }
            }

            // 如果是图片（无论是通过 content-type 还是扩展名识别），则不下载
            const lowerExt = ext.toLowerCase();
            if (
              contentType.startsWith("image/") ||
              lowerExt === ".png" ||
              lowerExt === ".jpg" ||
              lowerExt === ".jpeg" ||
              lowerExt === ".gif" ||
              lowerExt === ".webp"
            ) {
              continue;
            }

            const rawName = `invoice_link_${msg.uid}_${linkIndex}${
              ext || ""
            }`;
            const safeName = rawName.replace(/[\\/:*?"<>|]/g, "_");
            const filePath = path.join(downloadDir, safeName);

            await fs.writeFile(filePath, buf);
            attachments.push({ filename: safeName, filePath });

            linkIndex += 1;
          } catch {
            // 单个链接失败忽略即可，避免影响整批邮件
          }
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

