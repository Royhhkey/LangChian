import { ChatOpenAI } from "@langchain/openai";

/**
 * DeepSeek ChatOpenAI 封装
 *
 * 环境变量：
 * - DEEPSEEK_API_KEY：你的 DeepSeek API Key
 */
export function createDeepSeekChat(model = "deepseek-chat") {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    throw new Error(
      "缺少环境变量 DEEPSEEK_API_KEY。PowerShell 示例：$env:DEEPSEEK_API_KEY='你的key'"
    );
  }

  const llm = new ChatOpenAI({
    model,
    apiKey,
    configuration: {
      baseURL: "https://api.deepseek.com",
    },
  });

  return llm;
}

