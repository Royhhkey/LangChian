import "dotenv/config";
import { runInvoiceAgent } from "./qqInvoiceAgent.js";

async function main() {
  await runInvoiceAgent();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

