/**
 * Test runner for behavioral regression testing
 */

import { TestCase, TestResult, TestSuite, TestSuiteResult, Assertion, AssertionResult, Session, ReplayResult, Turn } from './types.js';
import { Replayer, ReplayOptions } from './replayer.js';
import { readFileSync, existsSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import { glob } from 'glob';

export interface TestRunnerOptions extends ReplayOptions {
  verbose?: boolean;
  bail?: boolean;
  filter?: string;
  reporter?: 'console' | 'json' | 'junit';
}

export class TestRunner {
  private options: TestRunnerOptions;

  constructor(options: TestRunnerOptions = {}) {
    this.options = options;
  }

  async runSuite(suite: TestSuite): Promise<TestSuiteResult> {
    const startTime = Date.now();
    const results: TestResult[] = [];
    let passed = 0;
    let failed = 0;
    let skipped = 0;

    const replayerOptions: ReplayOptions = {
      ...this.options,
      model: suite.setup?.model ?? this.options.model,
      baseUrl: suite.setup?.base_url ?? this.options.baseUrl,
    };

    for (const test of suite.tests) {
      // Apply filter if specified
      if (this.options.filter && !test.name.includes(this.options.filter)) {
        skipped++;
        continue;
      }

      const result = await this.runTest(test, replayerOptions);
      results.push(result);

      if (result.passed) {
        passed++;
      } else {
        failed++;
        if (this.options.bail) break;
      }
    }

    return {
      suite: suite.name,
      passed,
      failed,
      skipped,
      duration_ms: Date.now() - startTime,
      results,
    };
  }

  async runTest(test: TestCase, options: ReplayOptions): Promise<TestResult> {
    const startTime = Date.now();
    const assertionResults: AssertionResult[] = [];

    try {
      // Load session
      const session = await this.loadSession(test.session);

      // Replay the session
      const replayer = new Replayer({
        ...options,
        model: test.model ?? options.model,
      });

      const replayResult = await replayer.replay(session);

      // Run assertions
      for (const assertion of test.assertions) {
        const result = this.runAssertion(assertion, replayResult);
        assertionResults.push(result);
      }

      const passed = assertionResults.every(r => r.passed);

      return {
        test,
        passed,
        duration_ms: Date.now() - startTime,
        assertions: assertionResults,
      };
    } catch (error) {
      return {
        test,
        passed: false,
        duration_ms: Date.now() - startTime,
        assertions: assertionResults,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async loadSession(path: string): Promise<Session> {
    if (path.startsWith('{')) {
      // Inline JSON session
      return JSON.parse(path);
    }

    if (!existsSync(path)) {
      throw new Error(`Session file not found: ${path}`);
    }

    const content = readFileSync(path, 'utf-8');
    return JSON.parse(content);
  }

  private runAssertion(assertion: Assertion, result: ReplayResult): AssertionResult {
    const turns = this.selectTurns(assertion.turn, result);

    switch (assertion.type) {
      case 'content_contains':
        return this.assertContentContains(assertion, turns, true);

      case 'content_not_contains':
        return this.assertContentContains(assertion, turns, false);

      case 'tool_called':
        return this.assertToolCalled(assertion, turns, true);

      case 'tool_not_called':
        return this.assertToolCalled(assertion, turns, false);

      case 'tool_args_match':
        return this.assertToolArgsMatch(assertion, turns);

      case 'finish_reason':
        return this.assertFinishReason(assertion, turns);

      case 'custom':
        return this.assertCustom(assertion, result);

      default:
        return {
          assertion,
          passed: false,
          message: `Unknown assertion type: ${assertion.type}`,
        };
    }
  }

  private selectTurns(selector: Assertion['turn'], result: ReplayResult): Turn[] {
    if (selector === undefined || selector === 'any') {
      return result.turns.map(t => ({
        ...t.original,
        response: t.replayed.response,
        latency_ms: t.replayed.latency_ms,
      }));
    }

    if (selector === 'last') {
      const last = result.turns[result.turns.length - 1];
      if (!last) return [];
      return [{
        ...last.original,
        response: last.replayed.response,
        latency_ms: last.replayed.latency_ms,
      }];
    }

    if (typeof selector === 'number') {
      const turn = result.turns[selector];
      if (!turn) return [];
      return [{
        ...turn.original,
        response: turn.replayed.response,
        latency_ms: turn.replayed.latency_ms,
      }];
    }

    return [];
  }

  private assertContentContains(assertion: Assertion, turns: Turn[], shouldContain: boolean): AssertionResult {
    const value = String(assertion.value);

    for (const turn of turns) {
      const content = turn.response.choices[0]?.message?.content ?? '';
      const contains = content.includes(value);

      if (shouldContain && contains) {
        return { assertion, passed: true, actual: content };
      }
      if (!shouldContain && contains) {
        return {
          assertion,
          passed: false,
          actual: content,
          message: assertion.message ?? `Content should not contain "${value}"`,
        };
      }
    }

    if (shouldContain) {
      return {
        assertion,
        passed: false,
        message: assertion.message ?? `Content does not contain "${value}"`,
      };
    }

    return { assertion, passed: true };
  }

  private assertToolCalled(assertion: Assertion, turns: Turn[], shouldBeCalled: boolean): AssertionResult {
    const toolName = String(assertion.value);

    for (const turn of turns) {
      const toolCalls = turn.response.choices[0]?.message?.tool_calls ?? [];
      const called = toolCalls.some(tc => tc.function.name === toolName);

      if (shouldBeCalled && called) {
        return { assertion, passed: true, actual: toolCalls.map(tc => tc.function.name) };
      }
      if (!shouldBeCalled && called) {
        return {
          assertion,
          passed: false,
          actual: toolCalls.map(tc => tc.function.name),
          message: assertion.message ?? `Tool "${toolName}" should not be called`,
        };
      }
    }

    if (shouldBeCalled) {
      return {
        assertion,
        passed: false,
        message: assertion.message ?? `Tool "${toolName}" was not called`,
      };
    }

    return { assertion, passed: true };
  }

  private assertToolArgsMatch(assertion: Assertion, turns: Turn[]): AssertionResult {
    const expected = assertion.value as Record<string, unknown>;
    const toolName = expected.tool as string;

    for (const turn of turns) {
      const toolCalls = turn.response.choices[0]?.message?.tool_calls ?? [];
      const call = toolCalls.find(tc => tc.function.name === toolName);

      if (call) {
        try {
          const args = JSON.parse(call.function.arguments);
          const matches = Object.entries(expected.args as Record<string, unknown>).every(
            ([key, value]) => args[key] === value
          );

          if (matches) {
            return { assertion, passed: true, actual: args };
          }

          return {
            assertion,
            passed: false,
            actual: args,
            message: assertion.message ?? `Tool arguments do not match expected values`,
          };
        } catch {
          return {
            assertion,
            passed: false,
            message: `Failed to parse tool arguments for ${toolName}`,
          };
        }
      }
    }

    return {
      assertion,
      passed: false,
      message: assertion.message ?? `Tool "${toolName}" was not called`,
    };
  }

  private assertFinishReason(assertion: Assertion, turns: Turn[]): AssertionResult {
    const expected = String(assertion.value);

    for (const turn of turns) {
      const actual = turn.response.choices[0]?.finish_reason;
      if (actual === expected) {
        return { assertion, passed: true, actual };
      }
    }

    return {
      assertion,
      passed: false,
      message: assertion.message ?? `Expected finish_reason "${expected}"`,
    };
  }

  private assertCustom(assertion: Assertion, result: ReplayResult): AssertionResult {
    // Custom assertions allow arbitrary JavaScript evaluation
    // The value should be a function string or expression
    try {
      const fn = new Function('result', 'turns', `return ${assertion.value}`);
      const passed = fn(result, result.turns);

      return {
        assertion,
        passed: !!passed,
        message: passed ? undefined : assertion.message ?? 'Custom assertion failed',
      };
    } catch (error) {
      return {
        assertion,
        passed: false,
        message: `Custom assertion error: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

/**
 * Load test suites from YAML files
 */
export async function loadTestSuites(pattern: string): Promise<TestSuite[]> {
  const files = await glob(pattern);
  const suites: TestSuite[] = [];

  for (const file of files) {
    const content = readFileSync(file, 'utf-8');
    const suite = parseYaml(content) as TestSuite;
    suites.push(suite);
  }

  return suites;
}

/**
 * Generate JUnit XML report
 */
export function generateJunitReport(results: TestSuiteResult[]): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');

  const totalTests = results.reduce((sum, r) => sum + r.results.length, 0);
  const totalFailures = results.reduce((sum, r) => sum + r.failed, 0);
  const totalTime = results.reduce((sum, r) => sum + r.duration_ms, 0) / 1000;

  lines.push(`<testsuites tests="${totalTests}" failures="${totalFailures}" time="${totalTime.toFixed(3)}">`);

  for (const suite of results) {
    const suiteTime = suite.duration_ms / 1000;
    lines.push(`  <testsuite name="${escapeXml(suite.suite)}" tests="${suite.results.length}" failures="${suite.failed}" time="${suiteTime.toFixed(3)}">`);

    for (const result of suite.results) {
      const testTime = result.duration_ms / 1000;
      lines.push(`    <testcase name="${escapeXml(result.test.name)}" time="${testTime.toFixed(3)}">`);

      if (!result.passed) {
        const message = result.error ?? result.assertions.find(a => !a.passed)?.message ?? 'Test failed';
        lines.push(`      <failure message="${escapeXml(message)}">`);
        lines.push(`        ${escapeXml(JSON.stringify(result.assertions, null, 2))}`);
        lines.push('      </failure>');
      }

      lines.push('    </testcase>');
    }

    lines.push('  </testsuite>');
  }

  lines.push('</testsuites>');
  return lines.join('\n');
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
