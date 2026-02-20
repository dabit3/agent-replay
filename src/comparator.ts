/**
 * Comparison utilities for analyzing behavioral differences
 */

import { Turn, TurnComparison, Difference, Message, ToolCall, ReplayResult } from './types.js';
import * as diff from 'diff';

export function compareTurns(original: Turn, replayed: Turn): TurnComparison {
  const originalMsg = original.response.choices[0]?.message;
  const replayedMsg = replayed.response.choices[0]?.message;

  const differences: Difference[] = [];

  // Compare content
  const contentMatch = compareContent(originalMsg?.content, replayedMsg?.content, differences);

  // Compare tool calls
  const toolCallsMatch = compareToolCalls(originalMsg?.tool_calls, replayedMsg?.tool_calls, differences);

  // Compare finish reason
  const originalFinish = original.response.choices[0]?.finish_reason;
  const replayedFinish = replayed.response.choices[0]?.finish_reason;
  if (originalFinish !== replayedFinish) {
    differences.push({
      type: 'finish_reason',
      original: originalFinish ?? 'null',
      replayed: replayedFinish ?? 'null',
    });
  }

  return {
    content_match: contentMatch,
    tool_calls_match: toolCallsMatch,
    differences,
  };
}

function compareContent(original: string | null | undefined, replayed: string | null | undefined, differences: Difference[]): boolean {
  const origStr = original ?? '';
  const repStr = replayed ?? '';

  if (origStr === repStr) return true;

  // Normalize whitespace for comparison
  const normalizedOrig = normalizeText(origStr);
  const normalizedRep = normalizeText(repStr);

  if (normalizedOrig === normalizedRep) return true;

  differences.push({
    type: 'content',
    original: origStr,
    replayed: repStr,
  });

  return false;
}

function compareToolCalls(
  original: ToolCall[] | undefined,
  replayed: ToolCall[] | undefined,
  differences: Difference[]
): boolean {
  const origCalls = original ?? [];
  const repCalls = replayed ?? [];

  if (origCalls.length === 0 && repCalls.length === 0) return true;

  let match = true;

  // Check for missing or extra tool calls
  const origNames = origCalls.map(c => c.function.name);
  const repNames = repCalls.map(c => c.function.name);

  if (JSON.stringify(origNames.sort()) !== JSON.stringify(repNames.sort())) {
    differences.push({
      type: 'tool_call',
      original: JSON.stringify(origNames),
      replayed: JSON.stringify(repNames),
    });
    match = false;
  }

  // Compare arguments for matching tool calls
  for (const origCall of origCalls) {
    const repCall = repCalls.find(c => c.function.name === origCall.function.name);
    if (repCall) {
      try {
        const origArgs = JSON.parse(origCall.function.arguments);
        const repArgs = JSON.parse(repCall.function.arguments);

        if (!deepEqual(origArgs, repArgs)) {
          differences.push({
            type: 'tool_args',
            path: origCall.function.name,
            original: origCall.function.arguments,
            replayed: repCall.function.arguments,
          });
          match = false;
        }
      } catch {
        // If JSON parse fails, compare as strings
        if (origCall.function.arguments !== repCall.function.arguments) {
          differences.push({
            type: 'tool_args',
            path: origCall.function.name,
            original: origCall.function.arguments,
            replayed: repCall.function.arguments,
          });
          match = false;
        }
      }
    }
  }

  return match;
}

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }

  if (Array.isArray(a) !== Array.isArray(b)) return false;

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);

  if (keysA.length !== keysB.length) return false;

  return keysA.every(key => 
    deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
  );
}

/**
 * Generate a human-readable diff report
 */
export function generateDiffReport(result: ReplayResult): string {
  const lines: string[] = [];

  lines.push(`Replay Report: ${result.session_id}`);
  lines.push(`Replayed at: ${result.replayed_at}`);
  lines.push(`Model: ${result.model}`);
  lines.push('');
  lines.push('Summary:');
  lines.push(`  Total turns: ${result.summary.total_turns}`);
  lines.push(`  Matching: ${result.summary.matching_turns}`);
  lines.push(`  Divergent: ${result.summary.divergent_turns}`);
  lines.push(`  Match rate: ${(result.summary.match_rate * 100).toFixed(1)}%`);
  lines.push('');
  lines.push(`  Avg latency (original): ${result.summary.avg_latency_original_ms}ms`);
  lines.push(`  Avg latency (replayed): ${result.summary.avg_latency_replayed_ms}ms`);
  lines.push('');

  const divergentTurns = result.turns.filter(t => t.comparison.differences.length > 0);

  if (divergentTurns.length > 0) {
    lines.push('Divergent Turns:');
    lines.push('');

    for (const turn of divergentTurns) {
      lines.push(`Turn ${turn.index}:`);
      
      for (const d of turn.comparison.differences) {
        lines.push(`  [${d.type}]${d.path ? ` ${d.path}` : ''}`);
        
        if (d.type === 'content') {
          const textDiff = diff.diffWords(d.original, d.replayed);
          lines.push('    Original (first 200 chars):');
          lines.push(`      ${d.original.slice(0, 200)}${d.original.length > 200 ? '...' : ''}`);
          lines.push('    Replayed (first 200 chars):');
          lines.push(`      ${d.replayed.slice(0, 200)}${d.replayed.length > 200 ? '...' : ''}`);
        } else {
          lines.push(`    Original: ${d.original}`);
          lines.push(`    Replayed: ${d.replayed}`);
        }
        lines.push('');
      }
    }
  } else {
    lines.push('All turns matched!');
  }

  return lines.join('\n');
}

/**
 * Export comparison results as JSON for further analysis
 */
export function exportComparisonJson(result: ReplayResult): string {
  return JSON.stringify({
    session_id: result.session_id,
    replayed_at: result.replayed_at,
    model: result.model,
    summary: result.summary,
    divergent_turns: result.turns
      .filter(t => t.comparison.differences.length > 0)
      .map(t => ({
        index: t.index,
        differences: t.comparison.differences,
      })),
  }, null, 2);
}

/**
 * Calculate semantic similarity between two texts (simple heuristic)
 */
export function calculateSimilarity(a: string, b: string): number {
  if (a === b) return 1.0;
  if (!a || !b) return 0.0;

  // Normalize and tokenize
  const tokensA = new Set(a.toLowerCase().split(/\s+/));
  const tokensB = new Set(b.toLowerCase().split(/\s+/));

  // Jaccard similarity
  const intersection = new Set([...tokensA].filter(x => tokensB.has(x)));
  const union = new Set([...tokensA, ...tokensB]);

  return intersection.size / union.size;
}
