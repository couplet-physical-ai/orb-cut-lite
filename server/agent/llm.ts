/**
 * The agent's model client: one streamed Messages call per turn through the Exowatt LLM gateway
 * (ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY, injected by the platform; LLM_GATEWAY_URL /
 * LLM_API_KEY as a fallback). Tests install a scripted fake with `setAgentLlmForTests`.
 */
import Anthropic, { APIConnectionError, APIError, APIUserAbortError } from "@anthropic-ai/sdk";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { config } from "../config";

export type TurnParams = Omit<MessageCreateParamsNonStreaming, "stream">;

export interface AgentLlm {
  /** run one model turn; `onText` gets the reply text as it streams; abort with `signal` */
  turn(params: TurnParams, opts: { signal: AbortSignal; onText: (delta: string) => void }): Promise<Message>;
}

/** the gateway is not configured, unreachable, or refused the request */
export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

let override: AgentLlm | null = null;
let cached: { key: string; llm: AgentLlm } | null = null;

/** for tests: a fake model, or null to go back to the gateway */
export function setAgentLlmForTests(llm: AgentLlm | null): void {
  override = llm;
}

function gateway(): { baseURL: string; apiKey: string } | null {
  const baseURL = (config.llm.anthropicBaseUrl || process.env.ANTHROPIC_BASE_URL || config.llm.gatewayUrl || "").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  const apiKey = (config.llm.anthropicApiKey || process.env.ANTHROPIC_API_KEY || config.llm.apiKey || "").trim();
  return baseURL && apiKey ? { baseURL, apiKey } : null;
}

export function agentLlmConfigured(): boolean {
  return !!override || !!gateway();
}

export function agentLlm(): AgentLlm {
  if (override) return override;
  const g = gateway();
  if (!g) throw new GatewayError("The agent isn't set up on this server: no LLM gateway is configured (ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY).");
  const key = `${g.baseURL}|${g.apiKey.length}`;
  if (cached?.key === key) return cached.llm;
  const client = new Anthropic({ baseURL: g.baseURL, apiKey: g.apiKey, maxRetries: 2, timeout: 180_000 });
  const llm: AgentLlm = {
    async turn(params, { signal, onText }) {
      try {
        const stream = client.messages.stream(params, { signal });
        stream.on("text", (delta) => onText(delta));
        return await stream.finalMessage();
      } catch (err) {
        throw toGatewayError(err);
      }
    },
  };
  cached = { key, llm };
  return llm;
}

/** SDK errors -> GatewayError with a message fit for the chat (never the key) */
export function toGatewayError(err: unknown): Error {
  if (err instanceof APIUserAbortError) return err;
  if (err instanceof GatewayError) return err;
  if (err instanceof APIConnectionError) return new GatewayError(`couldn't reach the LLM gateway (${err.message.replace(/\s+/g, " ").slice(0, 160)})`);
  if (err instanceof APIError) {
    const raw = (err.error as { error?: { message?: string } } | undefined)?.error?.message ?? err.message;
    const msg = String(raw).replace(/(sk|ocl)[-_][A-Za-z0-9_-]{8,}/g, "[redacted]").replace(/\s+/g, " ").slice(0, 240);
    return new GatewayError(`the LLM gateway answered ${err.status ?? "an error"}: ${msg}`, err.status ?? null);
  }
  return err instanceof Error ? err : new Error(String(err));
}
