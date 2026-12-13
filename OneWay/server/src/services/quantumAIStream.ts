import { AIMessage, AIPersonalization, QuantumAIError, quantumAIProviderRequest } from "./quantumAI";

// Provider framing and reasoning tags can cross arbitrary network chunk boundaries.
// Only visible assistant text is exposed; provider diagnostics never leave this module.
class VisibleText {
  private pending = "";
  private hidden = false;
  push(text: string, final = false): string {
    this.pending += text;
    let visible = "";
    for (;;) {
      const marker = this.hidden ? "</think>" : "<think>";
      const index = this.pending.indexOf(marker);
      if (index >= 0) {
        if (!this.hidden) visible += this.pending.slice(0, index);
        this.pending = this.pending.slice(index + marker.length);
        this.hidden = !this.hidden;
        continue;
      }
      let retain = 0;
      for (let n = 1; n < marker.length; n++) if (this.pending.endsWith(marker.slice(0, n))) retain = n;
      if (final) {
        if (this.hidden || retain) throw new QuantumAIError(503, "ai_invalid_response");
        visible += this.pending;
        this.pending = "";
      } else {
        if (!this.hidden) visible += this.pending.slice(0, this.pending.length - retain);
        this.pending = this.pending.slice(this.pending.length - retain);
      }
      return visible;
    }
  }
}

export async function quantumAIStreamReply(
  messages: AIMessage[], revision: string, delta: (text: string) => Promise<void>,
  signal?: AbortSignal, request: typeof fetch = fetch, personalization?: AIPersonalization
): Promise<{ text: string; model: string }> {
  const provider = quantumAIProviderRequest(messages, revision, "chat", personalization, true);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 90_000);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancelReader = () => { void reader?.cancel().catch(() => {}); };
  controller.signal.addEventListener("abort", cancelReader, { once: true });
  let text = "", whitespace = "", bytes = 0, terminal = false, finish = false;
  const visible = new VisibleText();
  async function emit(value: string) {
    // Match the buffered route's trim without rewriting any already-delivered text.
    const content = text ? whitespace + value : (whitespace + value).replace(/^\s+/, "");
    const chunk = content.trimEnd();
    whitespace = content.slice(chunk.length);
    if (text.length + content.length > 4000) throw new QuantumAIError(422, "ai_response_too_long");
    text += chunk;
    if (chunk) await delta(chunk);
  }
  async function append(value: unknown) {
    if (typeof value !== "string") throw new QuantumAIError(503, "ai_invalid_response");
    await emit(visible.push(value));
  }
  async function event(data: string) {
    if (terminal) throw new QuantumAIError(503, "ai_invalid_response");
    if (provider.settings.protocol === "openai" && data === "[DONE]") {
      if (!finish) throw new QuantumAIError(503, "ai_stream_incomplete");
      terminal = true; return;
    }
    let body: any;
    try { body = JSON.parse(data); } catch { throw new QuantumAIError(503, "ai_invalid_response"); }
    if (!body || typeof body !== "object" || body.error) throw new QuantumAIError(503, "ai_invalid_response");
    if (provider.settings.protocol === "ollama") {
      if (typeof body.done !== "boolean" || typeof body.message?.content !== "string") throw new QuantumAIError(503, "ai_invalid_response");
      if (body.done_reason === "length") throw new QuantumAIError(422, "ai_response_truncated");
      await append(body.message.content);
      if (body.done) terminal = true;
    } else {
      // Usage-only events may precede [DONE]. Function/tool output is never executable.
      if (Array.isArray(body.choices) && body.choices.length === 0 && body.usage) return;
      const choice = body.choices?.[0];
      if (!choice || !choice.delta || typeof choice.delta !== "object" || choice.delta.tool_calls || choice.delta.function_call)
        throw new QuantumAIError(503, "ai_invalid_response");
      if (choice.finish_reason != null && choice.finish_reason !== "stop") throw new QuantumAIError(422, "ai_response_truncated");
      if (finish) throw new QuantumAIError(503, "ai_invalid_response");
      if (choice.delta.content != null) await append(choice.delta.content);
      if (choice.finish_reason === "stop") finish = true;
    }
  }
  try {
    const response = await request(provider.url, { method: "POST", redirect: "error", signal: controller.signal,
      headers: provider.headers, body: provider.body });
    if (!response.ok) throw new QuantumAIError(response.status === 429 ? 429 : 503, "ai_unavailable");
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body || !(provider.settings.protocol === "ollama" ? /application\/(?:x-)?ndjson/.test(contentType) : /text\/event-stream/.test(contentType)))
      throw new QuantumAIError(503, "ai_invalid_response");
    reader = response.body.getReader();
    if (controller.signal.aborted) cancelReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "", data: string[] = [];
    async function line(value: string) {
      if (provider.settings.protocol === "ollama") { if (value.trim()) await event(value); return; }
      if (value === "") { if (data.length) { await event(data.join("\n")); data = []; } return; }
      if (value.startsWith(":")) return;
      if (value.startsWith("data:")) data.push(value.slice(5).replace(/^ /, ""));
      else if (!/^(event|id|retry):/.test(value)) throw new QuantumAIError(503, "ai_invalid_response");
    }
    while (!terminal) {
      const chunk = await reader.read();
      if (controller.signal.aborted) throw new QuantumAIError(503, timedOut ? "ai_timed_out" : "ai_cancelled");
      if (chunk.done) { pending += decoder.decode(); break; }
      bytes += chunk.value.byteLength;
      if (bytes > 1_000_000) throw new QuantumAIError(503, "ai_invalid_response");
      pending += decoder.decode(chunk.value, { stream: true });
      if (pending.length > 65536 || data.join("\n").length > 65536) throw new QuantumAIError(503, "ai_invalid_response");
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const value = pending.slice(0, end).replace(/\r$/, ""); pending = pending.slice(end + 1);
        await line(value);
        if (terminal) break;
      }
    }
    // Framing must finish cleanly. Never treat EOF after a partial answer as success.
    if (!terminal && provider.settings.protocol === "ollama" && pending.trim()) await event(pending);
    if (!terminal || data.length) throw new QuantumAIError(503, "ai_stream_incomplete");
    const tail = visible.push("", true);
    await emit(tail);
    if (!text.trim()) throw new QuantumAIError(503, "ai_invalid_response");
    return { text, model: "Qwen" };
  } catch (error) {
    if (controller.signal.aborted) throw new QuantumAIError(503, timedOut ? "ai_timed_out" : "ai_cancelled");
    if (error instanceof QuantumAIError) throw error;
    throw new QuantumAIError(503, "ai_invalid_response");
  } finally {
    clearTimeout(timer); signal?.removeEventListener("abort", abort); controller.abort();
    controller.signal.removeEventListener("abort", cancelReader);
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}
