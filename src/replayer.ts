/**
 * Replay engine - re-runs recorded sessions against LLM APIs
 */

import { Session, Turn, ReplayResult, ReplayedTurn, ReplaySummary, Message } from './types.js';
import { compareTurns } from './comparator.js';

export interface ReplayOptions {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  stopAtTurn?: number;
  onProgress?: (turn: number, total: number) => void;
}

export class Replayer {
  private options: ReplayOptions;

  constructor(options: ReplayOptions = {}) {
    this.options = {
      baseUrl: options.baseUrl ?? 'https://api.openai.com',
      apiKey: options.apiKey ?? process.env.OPENAI_API_KEY,
      ...options,
    };
  }

  async replay(session: Session): Promise<ReplayResult> {
    const replayedTurns: ReplayedTurn[] = [];
    const stopAt = this.options.stopAtTurn ?? session.turns.length;

    for (let i = 0; i < Math.min(session.turns.length, stopAt); i++) {
      const turn = session.turns[i];
      this.options.onProgress?.(i + 1, stopAt);

      // Build the request with any overrides
      const request = this.buildRequest(turn, session.turns.slice(0, i));
      
      const startTime = Date.now();
      const response = await this.callApi(request);
      const latency = Date.now() - startTime;

      const comparison = compareTurns(turn, {
        ...turn,
        response,
        latency_ms: latency,
      });

      replayedTurns.push({
        index: i,
        original: turn,
        replayed: {
          response,
          latency_ms: latency,
        },
        comparison,
      });
    }

    const summary = this.calculateSummary(replayedTurns);

    return {
      session_id: session.id,
      replayed_at: new Date().toISOString(),
      model: this.options.model ?? session.turns[0]?.request.model ?? 'unknown',
      turns: replayedTurns,
      summary,
    };
  }

  private buildRequest(turn: Turn, previousTurns: Turn[]): Record<string, unknown> {
    const request: Record<string, unknown> = { ...turn.request };

    // Apply model override
    if (this.options.model) {
      request.model = this.options.model;
    }

    // Apply temperature override
    if (this.options.temperature !== undefined) {
      request.temperature = this.options.temperature;
    }

    // Apply max tokens override
    if (this.options.maxTokens !== undefined) {
      request.max_tokens = this.options.maxTokens;
    }

    return request;
  }

  private async callApi(request: Record<string, unknown>): Promise<Turn['response']> {
    const url = `${this.options.baseUrl}/v1/chat/completions`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.options.apiKey}`,
      },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`API request failed: ${response.status} - ${error}`);
    }

    return await response.json() as Turn['response'];
  }

  private calculateSummary(turns: ReplayedTurn[]): ReplaySummary {
    const matchingTurns = turns.filter(t => 
      t.comparison.content_match && t.comparison.tool_calls_match
    ).length;

    const avgLatencyOriginal = turns.reduce((sum, t) => sum + t.original.latency_ms, 0) / turns.length;
    const avgLatencyReplayed = turns.reduce((sum, t) => sum + t.replayed.latency_ms, 0) / turns.length;

    const totalTokensOriginal = turns.reduce((sum, t) => sum + (t.original.response.usage?.total_tokens ?? 0), 0);
    const totalTokensReplayed = turns.reduce((sum, t) => sum + (t.replayed.response.usage?.total_tokens ?? 0), 0);

    return {
      total_turns: turns.length,
      matching_turns: matchingTurns,
      divergent_turns: turns.length - matchingTurns,
      match_rate: turns.length > 0 ? matchingTurns / turns.length : 0,
      avg_latency_original_ms: Math.round(avgLatencyOriginal),
      avg_latency_replayed_ms: Math.round(avgLatencyReplayed),
      total_tokens_original: totalTokensOriginal,
      total_tokens_replayed: totalTokensReplayed,
    };
  }
}

/**
 * Replay with message injection - useful for testing prompt variations
 */
export class VariantReplayer extends Replayer {
  private messageTransforms: ((messages: Message[]) => Message[])[] = [];

  addTransform(transform: (messages: Message[]) => Message[]): this {
    this.messageTransforms.push(transform);
    return this;
  }

  replaceSystemPrompt(newPrompt: string): this {
    return this.addTransform((messages) => {
      return messages.map(m => 
        m.role === 'system' ? { ...m, content: newPrompt } : m
      );
    });
  }

  appendToSystemPrompt(addition: string): this {
    return this.addTransform((messages) => {
      return messages.map(m => 
        m.role === 'system' ? { ...m, content: `${m.content}\n\n${addition}` } : m
      );
    });
  }

  injectMessage(index: number, message: Message): this {
    return this.addTransform((messages) => {
      const result = [...messages];
      result.splice(index, 0, message);
      return result;
    });
  }
}

/**
 * Batch replay multiple sessions
 */
export async function batchReplay(
  sessions: Session[],
  options: ReplayOptions,
  onSessionComplete?: (result: ReplayResult, index: number) => void
): Promise<ReplayResult[]> {
  const replayer = new Replayer(options);
  const results: ReplayResult[] = [];

  for (let i = 0; i < sessions.length; i++) {
    const result = await replayer.replay(sessions[i]);
    results.push(result);
    onSessionComplete?.(result, i);
  }

  return results;
}
