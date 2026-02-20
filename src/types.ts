/**
 * Core types for agent-replay session format
 */

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface Turn {
  index: number;
  timestamp: string;
  request: {
    model: string;
    messages: Message[];
    tools?: ToolDefinition[];
    temperature?: number;
    max_tokens?: number;
    [key: string]: unknown;
  };
  response: {
    id: string;
    model: string;
    choices: {
      index: number;
      message: Message;
      finish_reason: string;
    }[];
    usage?: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    };
  };
  latency_ms: number;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface Session {
  id: string;
  name?: string;
  description?: string;
  recorded_at: string;
  provider: 'openai' | 'anthropic' | 'generic';
  base_url?: string;
  tags?: string[];
  turns: Turn[];
  metadata?: Record<string, unknown>;
}

export interface ReplayResult {
  session_id: string;
  replayed_at: string;
  model: string;
  turns: ReplayedTurn[];
  summary: ReplaySummary;
}

export interface ReplayedTurn {
  index: number;
  original: Turn;
  replayed: {
    response: Turn['response'];
    latency_ms: number;
  };
  comparison: TurnComparison;
}

export interface TurnComparison {
  content_match: boolean;
  tool_calls_match: boolean;
  semantic_similarity?: number;
  differences: Difference[];
}

export interface Difference {
  type: 'content' | 'tool_call' | 'tool_args' | 'finish_reason';
  path?: string;
  original: string;
  replayed: string;
}

export interface ReplaySummary {
  total_turns: number;
  matching_turns: number;
  divergent_turns: number;
  match_rate: number;
  avg_latency_original_ms: number;
  avg_latency_replayed_ms: number;
  total_tokens_original: number;
  total_tokens_replayed: number;
}

export interface TestCase {
  name: string;
  description?: string;
  session: string; // path or inline session
  model?: string;
  assertions: Assertion[];
}

export interface Assertion {
  type: 'content_contains' | 'content_not_contains' | 'tool_called' | 'tool_not_called' | 'tool_args_match' | 'finish_reason' | 'custom';
  turn?: number | 'any' | 'last';
  value: string | Record<string, unknown>;
  message?: string;
}

export interface TestResult {
  test: TestCase;
  passed: boolean;
  duration_ms: number;
  assertions: AssertionResult[];
  error?: string;
}

export interface AssertionResult {
  assertion: Assertion;
  passed: boolean;
  actual?: unknown;
  message?: string;
}

export interface TestSuite {
  name: string;
  description?: string;
  tests: TestCase[];
  setup?: {
    model?: string;
    base_url?: string;
    variables?: Record<string, string>;
  };
}

export interface TestSuiteResult {
  suite: string;
  passed: number;
  failed: number;
  skipped: number;
  duration_ms: number;
  results: TestResult[];
}
