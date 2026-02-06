import { z } from "zod";
import { createAgent, tool } from "langchain";
import { createDeepSeekChat } from "./llm.js";
import { fetchInvoiceEmails, InvoiceEmail } from "./qqImap.js";
import { StructuredOutputParser } from "@langchain/core/output_parsers";
import { PromptTemplate } from "@langchain/core/prompts";

const invoiceSchema = z.object({
  id: z.string(),
  company: z.string(),
  industry: z.string(),
  amount: z.number(),
  currency: z.string().default("CNY"),
  date: z.string(),
});

const invoicesSchema = z.array(invoiceSchema);

type InvoiceInfo = z.infer<typeof invoiceSchema>;

interface IndustryStats {
  industry: string;
  totalAmount: number;
  count: number;
}

/**
 * 按时间范围从 QQ 邮箱拉取发票相关邮件，并通过 LLM 解析成结构化发票列表。
 *
 * months 表示要向前追溯的月份数，例如 1 表示最近一个月。
 */
async function getInvoices(options?: { months?: number }): Promise<InvoiceInfo[]> {
  const now = new Date();
  const months = options?.months && options.months > 0 ? options.months : 1;

  const since = new Date(now);
  since.setMonth(now.getMonth() - months);

  console.log(
    `开始从 QQ 邮箱拉取自 ${since.toISOString()} 以来的发票相关邮件...`
  );

  const emails = await fetchInvoiceEmails({
    limit: 200,
    since,
  });
  console.log(`共获取到 ${emails.length} 封包含“发票”关键字的邮件。`);

  console.log("调用大模型解析发票信息...");
  const invoices = await extractInvoicesWithLLM(emails);
  console.log(`成功解析出 ${invoices.length} 条发票记录。`);

  return invoices;
}

const getInvoiceStatsTool = tool(
  async (input: { industry?: string; months?: number }) => {
    const months = input.months && input.months > 0 ? input.months : 1;

    // 1）先用自然语言里的时间范围（months）来决定从 QQ 邮箱拉取多久以来的邮件
    const invoices = await getInvoices({ months });

    // 2）再根据开票日期做一次精确筛选
    const now = new Date();
    const cutoff = new Date(now);
    cutoff.setMonth(now.getMonth() - months);

    const filtered = invoices.filter((inv) => {
      const d = new Date(inv.date);
      if (Number.isNaN(d.getTime())) return false;
      if (d < cutoff || d > now) return false;
      if (input.industry && inv.industry) {
        return inv.industry.includes(input.industry);
      }
      return true;
    });

    const stats = calcIndustryStats(filtered);
    const totalAmount = filtered.reduce(
      (sum, inv) => sum + (inv.amount || 0),
      0
    );

    return {
      queryIndustry: input.industry ?? "全部行业",
      months,
      totalAmount,
      invoiceCount: filtered.length,
      industryBreakdown: stats,
    };
  },
  {
    name: "get_invoice_stats",
    description:
      "按行业和时间范围统计 QQ 邮箱发票金额，例如：最近半个月餐饮行业一共多少钱。",
    schema: z.object({
      industry: z
        .string()
        .optional()
        .describe("要统计的行业，比如“餐饮”、“交通出行”。为空表示全部行业。"),
      months: z
        .number()
        .int()
        .min(1)
        .max(24)
        .optional()
        .describe("向前追溯的月份数，例如 1 表示最近一个月（默认 1）。"),
    }),
  }
);

const invoiceAgent = createAgent({
  model: createDeepSeekChat(),
  tools: [getInvoiceStatsTool],
  systemPrompt:
    "你是一个财税发票助手，负责根据现有发票数据，回答用户关于各个行业、时间范围的报销统计问题。尽量调用 get_invoice_stats 工具获取精确数值，用中文回答。",
});

export async function askInvoiceAgent(question: string): Promise<string> {
  const result = await invoiceAgent.invoke({
    messages: [{ role: "user", content: question }],
  });

  const messages = result.messages;
  const last = messages[messages.length - 1];

  if (typeof last.content === "string") {
    return last.content;
  }

  return JSON.stringify(last.content, null, 2);
}

function buildInvoiceText(email: InvoiceEmail): string {
  const base = `邮件ID: ${email.id}
主题: ${email.subject}
发件人: ${email.from}
日期: ${email.date.toISOString()}
正文:
${email.text.slice(0, 1000)}
`;

  const attach =
    email.attachments.length > 0
      ? `附件文件名: ${email.attachments
          .map((a) => a.filename)
          .join(", ")}（内容未展开，仅作参考）`
      : "无附件";

  return `${base}\n${attach}`;
}

async function extractInvoicesWithLLM(
  emails: InvoiceEmail[]
): Promise<InvoiceInfo[]> {
  if (emails.length === 0) return [];

  const llm = createDeepSeekChat();

  const parser = StructuredOutputParser.fromZodSchema(invoicesSchema);

  const prompt = new PromptTemplate({
    template: [
      "你是一个财税助手，负责从 QQ 邮件内容中提取发票信息，并按统一结构输出 JSON。",
      "",
      "【任务要求】",
      "1. 每封邮件最多提取 1 张发票，忽略与发票无关的邮件。",
      "2. 字段说明：",
      "   - id: 直接用“邮件ID”（不要自己生成）。",
      "   - company: 发票上的开票方（公司或商户名称）。",
      "   - industry: 该公司所属行业，比如：餐饮、交通出行、办公用品、酒店住宿、通信服务、互联网服务 等。",
      "   - amount: 发票含税金额（数字）。如果找不到金额，填 0。",
      "   - currency: 货币，通常为 CNY。",
      "   - date: 选择最合理的开票日期，ISO8601 格式，例如 2025-01-15。",
      "",
      "3. 如果某封邮件不是发票（比如广告、通知），可以完全忽略，不必出现在结果中。",
      "",
      "【输出格式】",
      "只输出 JSON，不要任何解释文字。",
      "",
      "【邮件内容】",
      "{emails}",
      "",
      "{format_instructions}",
    ].join("\n"),
    inputVariables: ["emails"],
    partialVariables: {
      format_instructions: parser.getFormatInstructions(),
    },
  });

  const emailsText = emails.map(buildInvoiceText).join("\n\n---\n\n");

  const chain = prompt.pipe(llm).pipe(parser);

  const result = await chain.invoke({ emails: emailsText });
  return result;
}

function calcIndustryStats(invoices: InvoiceInfo[]): IndustryStats[] {
  const map = new Map<string, IndustryStats>();

  for (const inv of invoices) {
    const key = inv.industry || "未识别行业";
    const stat = map.get(key) || {
      industry: key,
      totalAmount: 0,
      count: 0,
    };
    stat.totalAmount += inv.amount || 0;
    stat.count += 1;
    map.set(key, stat);
  }

  return Array.from(map.values()).sort((a, b) => b.totalAmount - a.totalAmount);
}

export async function runInvoiceAgent() {
  // CLI 直接跑时，默认统计最近 12 个月的发票情况
  const invoices = await getInvoices({ months: 3 });

  const stats = calcIndustryStats(invoices);

  console.log("按行业统计结果（金额单位：元）：");
  for (const s of stats) {
    console.log(
      `${s.industry}：合计 ${s.totalAmount.toFixed(2)} 元，共 ${s.count} 张发票`
    );
  }

  console.log("\n详细发票列表：");
  for (const inv of invoices) {
    console.log(
      `邮件ID=${inv.id}, 公司=${inv.company}, 行业=${inv.industry}, 金额=${inv.amount}, 日期=${inv.date}`
    );
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const question = process.argv.slice(2).join(" ").trim();

  if (question) {
    askInvoiceAgent(question)
      .then((answer) => {
        console.log("Agent 答复：");
        console.log(answer);
      })
      .catch((err) => {
        console.error("运行发票 agent 出错：", err);
        process.exit(1);
      });
  } else {
    runInvoiceAgent().catch((err) => {
      console.error("运行发票 agent 出错：", err);
      process.exit(1);
    });
  }
}

