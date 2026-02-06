// import "dotenv/config";
// import { runInvoiceAgent } from "./qqInvoiceAgent.js";

// async function main() {
//   await runInvoiceAgent();
// }

// main().catch((err) => {
//   console.error(err);
//   process.exit(1);
// });

import "dotenv/config";
import { runInvoiceAgent } from "./qqInvoiceAgent.js";

async function main() {
  // 在代码里直接写你的问题
  const question = "最近1个月餐饮行业的报销金额是多少？";

  // 把问题传给 Agent，让它先解析 months/industry 再去统计
  await runInvoiceAgent(question);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});