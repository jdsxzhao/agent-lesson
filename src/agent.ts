import OpenAI from "openai";
import { executeTool, toolDefinitions, toOpenAITools } from "./tools.js";
import {
  buildDefaultSystemPrompt,
  buildUserContextReminder,
} from "./systemPrompt.js";
import { randomUUID } from "node:crypto";
import { saveSession } from "./session.js";
import { checkPermission } from "./permissions.js";
import {
  formatMemoriesForInjection,
  MAX_SESSION_MEMORY_BYTES,
  type MemoryPrefetch,
  type RelevantMemory,
  type SideQueryFn,
  startMemoryPrefetch,
} from "./memory.js";

export type AgentEvent =
  | {
    type: "tool_call";
    id: string;
    name: string;
    arguments: string;
  }
  | {
    type: "tool_result";
    id: string;
    name: string;
    result: string;
  }
  | {
    type: "text_delta";
    text: string;
  };
export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type AgentEventHandler = (event: AgentEvent) => void;

export interface Agent {
  readonly sessionId: string;
  loadHistory(history: Message[]): void;
  respond(
    message: string,
    onEvent?: AgentEventHandler,
    signal?: AbortSignal,
  ): Promise<OpenAI.Chat.Completions.ChatCompletionMessage>;
}

const request = async (
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  onEvent?: AgentEventHandler, 
  signal?: AbortSignal,

) => {
  const apiKey = process.env.API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "缺少 API_KEY，请在启动 yl 的终端中设置内部模型网关的 API Key。",
    );
  }

  // const response = await fetch(
  //   "https://api.deepseek.com/v1/chat/completions",
  //   {
  //     method: "POST",
  //     signal,
  //     headers: {
  //       "Content-Type": "application/json",
  //       Authorization: `Bearer ${apiKey}`,
  //     },
  //     body: JSON.stringify({
  //       model: "deepseek-flash",
  //       messages,
  //       tools: toOpenAITools(toolDefinitions),
  //     }),
  //   },
  // );
  const client = new OpenAI({
    apiKey,
    baseURL: "https://api.deepseek.com/v1",
  });
  const stream = client.chat.completions.stream(
    {
      model: "deepseek-flash",
      messages,
      tools: toOpenAITools(toolDefinitions),
    },
    { signal },
  );

  stream.on("content", (delta) => {
    onEvent?.({ type: "text_delta", text: delta });
  });

  return await stream.finalMessage();

  // let data;
  // try {
  //   data = await response.json();
  // } catch (error) {
  //   if (error instanceof Error && error.name === "AbortError") throw error;
  //   throw new Error(`模型网关返回非 JSON 响应（HTTP ${response.status}）。`);
  // }

  // const errorMessage = data?.error?.message ?? data?.message;
  // const detail =
  //   typeof errorMessage === "string"
  //     ? `：${errorMessage.replaceAll(apiKey, "[REDACTED]").slice(0, 500)}`
  //     : "";
  // if (!response.ok) {
  //   throw new Error(`模型请求失败（HTTP ${response.status}）${detail}`);
  // }

  // const message = data?.choices?.[0]?.message;
  // if (
  //   !message ||
  //   message.role !== "assistant" ||
  //   !(typeof message.content === "string" || message.content === null)
  // ) {
  //   throw new Error(
  //     `模型网关响应缺少有效的 choices[0].message（HTTP ${response.status}）${detail}`,
  //   );
  // }
  // return message as OpenAI.Chat.Completions.ChatCompletionMessage;
};

export interface CreateAgentOptions {
  sideQuery?: SideQueryFn;
  isSubAgent?: boolean;
}

const createDefaultSideQuery = (): SideQueryFn | null => {
  const apiKey = process.env.API_KEY?.trim();
  if (!apiKey) return null;

  const client = new OpenAI({
    apiKey,
    baseURL: "https://api.deepseek.com/v1",
  });

  return async (systemPrompt, userMessage, signal) => {
    const completion = await client.chat.completions.create(
      {
        model: "deepseek-flash",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
      },
      { signal },
    );
    return completion.choices[0]?.message?.content ?? "";
  };
};

export function createAgent(options: CreateAgentOptions = {}): Agent {
  const sessionId = randomUUID();
  const alreadySurfacedMemories = new Set<string>();
  let sessionMemoryBytes = 0;
  let messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: buildDefaultSystemPrompt(),
    },
  ];
  return {
    sessionId,
    loadHistory(history) {
      messages = [...history];
    },
    async respond(message, onEvent, signal) {
      if (message === "foo") {
        return {
          role: "assistant",
          content: "foo",
          refusal: null,
        };
      }

      // 此时只有一条 system 消息，说明还没添加过用户消息。
      const isFirstMessage = messages.length === 1;

      const content = isFirstMessage
        ? `${buildUserContextReminder()}\n\n${message}`
        : message;

      messages.push({ role: "user", content });

      // 用户消息进入后立即异步启动语义记忆预取，不阻塞第一次主模型调用。
      let memoryPrefetch: MemoryPrefetch | null = null;
      if (!options.isSubAgent) {
        const sideQuery = options.sideQuery ?? createDefaultSideQuery();
        if (sideQuery) {
          memoryPrefetch = startMemoryPrefetch(
            message,
            sideQuery,
            alreadySurfacedMemories,
            sessionMemoryBytes,
            signal,
          );
        }
      }

      while (true) {
        signal?.throwIfAborted();

        // 每次 API 调用前做非阻塞轮询：若预取已完成则注入记忆，否则跳过留待下一轮检查。
        if (memoryPrefetch && memoryPrefetch.settled && !memoryPrefetch.consumed) {
          memoryPrefetch.consumed = true;
          const memories = await memoryPrefetch.promise;
          const toInject: RelevantMemory[] = [];
          for (const m of memories) {
            const bytes = Buffer.byteLength(m.content, "utf-8");
            if (sessionMemoryBytes + bytes > MAX_SESSION_MEMORY_BYTES) {
              continue;
            }
            alreadySurfacedMemories.add(m.path);
            sessionMemoryBytes += bytes;
            toInject.push(m);
          }
          if (toInject.length > 0) {
            messages.push({
              role: "user",
              content: formatMemoriesForInjection(toInject),
            });
          }
        }

        const response = await request(messages,onEvent, signal);
        // 必须把包含 tool_calls 的 assistant 消息放回历史
        messages.push({
          role: "assistant",
          content: response.content,
          tool_calls: response.tool_calls,
        });
        if (response.tool_calls) {
          for (const toolCall of response.tool_calls) {
            if (toolCall.type !== "function") {
              throw new Error(`不支持的工具调用类型：${toolCall.type}`);
            }
            const name = toolCall.function.name;
            const args = toolCall.function.arguments;
            
            onEvent?.({
              type: "tool_call",
              id: toolCall.id,
              name,
              arguments: args,
            });
            let toolResponse: string = '';
            try {
              const input = JSON.parse(args);
              if (input === null || typeof input !== "object" || Array.isArray(input)) {
                throw new Error("工具参数必须是 JSON 对象");
              }

              const decision = checkPermission(toolCall.function.name, input);
              toolResponse = decision === "deny"
                ? `权限系统已拒绝执行 ${name}。`
                : await executeTool(name, args);
            } catch (error) {
              const detail =
                error instanceof Error ? error.message : String(error);
              toolResponse = `Tool ${name} 调用失败: ${detail}`;
            }
            onEvent?.({
              type: "tool_result",
              id: toolCall.id,
              name,
              result: toolResponse,
            });
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: toolResponse,
            });
          }
        } else {
          saveSession(sessionId, messages);
          return response;
        }
      }
    },
  };
}
