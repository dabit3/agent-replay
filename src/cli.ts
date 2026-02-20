#!/usr/bin/env node

/**
 * agent-replay CLI
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { Recorder } from './recorder.js';
import { Replayer, ReplayOptions } from './replayer.js';
import { generateDiffReport, exportComparisonJson } from './comparator.js';
import { TestRunner, loadTestSuites, generateJunitReport } from './test-runner.js';
import { Session, ReplayResult, TestSuite } from './types.js';

const program = new Command();

program
  .name('agent-replay')
  .description('Record, replay, and test AI agent sessions for behavioral regression testing')
  .version('1.0.0');

// Record command
program
  .command('record')
  .description('Start a recording proxy to capture LLM API calls')
  .option('-p, --port <port>', 'Proxy port', '8080')
  .option('-t, --target <url>', 'Target API URL', 'https://api.openai.com')
  .option('-o, --output <dir>', 'Output directory', './recordings')
  .option('-n, --name <name>', 'Session name')
  .action(async (options) => {
    console.log(chalk.blue('Starting recording proxy...'));
    console.log(`  Port: ${options.port}`);
    console.log(`  Target: ${options.target}`);
    console.log(`  Output: ${options.output}`);

    const recorder = new Recorder({
      port: parseInt(options.port),
      target: options.target,
      outputDir: options.output,
      sessionName: options.name,
      onTurn: (turn) => {
        console.log(chalk.green(`Recorded turn ${turn.index} (${turn.latency_ms}ms)`));
      },
    });

    await recorder.start();

    console.log('');
    console.log(chalk.yellow('Point your application to:'));
    console.log(`  OPENAI_BASE_URL=http://localhost:${options.port}/v1`);
    console.log('');
    console.log('Press Ctrl+C to stop recording');

    process.on('SIGINT', async () => {
      console.log('');
      console.log(chalk.blue('Stopping recorder...'));
      await recorder.stop();
      const session = recorder.getSession();
      console.log(chalk.green(`Saved session with ${session.turns.length} turns`));
      process.exit(0);
    });
  });

// Replay command
program
  .command('replay <session>')
  .description('Replay a recorded session against an LLM API')
  .option('-m, --model <model>', 'Model to use for replay')
  .option('-b, --base-url <url>', 'API base URL', 'https://api.openai.com')
  .option('-k, --api-key <key>', 'API key (or use OPENAI_API_KEY)')
  .option('-o, --output <file>', 'Output file for results')
  .option('--json', 'Output as JSON')
  .option('--stop-at <turn>', 'Stop after N turns')
  .action(async (sessionPath, options) => {
    if (!existsSync(sessionPath)) {
      console.error(chalk.red(`Session file not found: ${sessionPath}`));
      process.exit(1);
    }

    const session: Session = JSON.parse(readFileSync(sessionPath, 'utf-8'));
    console.log(chalk.blue(`Replaying session: ${session.name ?? session.id}`));
    console.log(`  Original turns: ${session.turns.length}`);
    console.log(`  Original model: ${session.turns[0]?.request.model ?? 'unknown'}`);
    console.log(`  Replay model: ${options.model ?? session.turns[0]?.request.model ?? 'unknown'}`);
    console.log('');

    const replayerOptions: ReplayOptions = {
      model: options.model,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey ?? process.env.OPENAI_API_KEY,
      stopAtTurn: options.stopAt ? parseInt(options.stopAt) : undefined,
      onProgress: (current, total) => {
        process.stdout.write(`\rReplaying turn ${current}/${total}...`);
      },
    };

    const replayer = new Replayer(replayerOptions);
    const result = await replayer.replay(session);
    console.log('');
    console.log('');

    if (options.json) {
      const output = exportComparisonJson(result);
      if (options.output) {
        writeFileSync(options.output, output);
        console.log(chalk.green(`Results saved to ${options.output}`));
      } else {
        console.log(output);
      }
    } else {
      const report = generateDiffReport(result);
      if (options.output) {
        writeFileSync(options.output, report);
        console.log(chalk.green(`Report saved to ${options.output}`));
      } else {
        console.log(report);
      }
    }

    // Summary
    console.log('');
    const matchColor = result.summary.match_rate === 1 ? chalk.green : 
                       result.summary.match_rate >= 0.8 ? chalk.yellow : chalk.red;
    console.log(matchColor(`Match rate: ${(result.summary.match_rate * 100).toFixed(1)}%`));
  });

// Compare command
program
  .command('compare <session1> <session2>')
  .description('Compare two session recordings')
  .option('-o, --output <file>', 'Output file')
  .action((session1Path, session2Path, options) => {
    const session1: Session = JSON.parse(readFileSync(session1Path, 'utf-8'));
    const session2: Session = JSON.parse(readFileSync(session2Path, 'utf-8'));

    console.log(chalk.blue('Comparing sessions:'));
    console.log(`  Session 1: ${session1.name ?? session1.id} (${session1.turns.length} turns)`);
    console.log(`  Session 2: ${session2.name ?? session2.id} (${session2.turns.length} turns)`);
    console.log('');

    const minTurns = Math.min(session1.turns.length, session2.turns.length);
    let matches = 0;

    for (let i = 0; i < minTurns; i++) {
      const t1 = session1.turns[i];
      const t2 = session2.turns[i];

      const msg1 = t1.response.choices[0]?.message;
      const msg2 = t2.response.choices[0]?.message;

      const contentMatch = msg1?.content === msg2?.content;
      const toolsMatch = JSON.stringify(msg1?.tool_calls) === JSON.stringify(msg2?.tool_calls);

      if (contentMatch && toolsMatch) {
        matches++;
        console.log(chalk.green(`Turn ${i}: match`));
      } else {
        console.log(chalk.red(`Turn ${i}: divergent`));
        if (!contentMatch) {
          console.log(chalk.dim('  Content differs'));
        }
        if (!toolsMatch) {
          console.log(chalk.dim('  Tool calls differ'));
        }
      }
    }

    console.log('');
    console.log(`Match rate: ${((matches / minTurns) * 100).toFixed(1)}%`);
  });

// Test command
program
  .command('test <pattern>')
  .description('Run behavioral tests from YAML test suite files')
  .option('-m, --model <model>', 'Model to use')
  .option('-b, --base-url <url>', 'API base URL', 'https://api.openai.com')
  .option('-k, --api-key <key>', 'API key')
  .option('-f, --filter <name>', 'Filter tests by name')
  .option('--bail', 'Stop on first failure')
  .option('--reporter <type>', 'Output format (console, json, junit)', 'console')
  .option('-o, --output <file>', 'Output file for reports')
  .action(async (pattern, options) => {
    const suites = await loadTestSuites(pattern);

    if (suites.length === 0) {
      console.error(chalk.red(`No test suites found matching: ${pattern}`));
      process.exit(1);
    }

    console.log(chalk.blue(`Found ${suites.length} test suite(s)`));
    console.log('');

    const runner = new TestRunner({
      model: options.model,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey ?? process.env.OPENAI_API_KEY,
      filter: options.filter,
      bail: options.bail,
      verbose: true,
    });

    const results = [];

    for (const suite of suites) {
      console.log(chalk.blue(`Running: ${suite.name}`));

      const result = await runner.runSuite(suite);
      results.push(result);

      for (const test of result.results) {
        const icon = test.passed ? chalk.green('✓') : chalk.red('✗');
        console.log(`  ${icon} ${test.test.name} (${test.duration_ms}ms)`);

        if (!test.passed) {
          for (const assertion of test.assertions.filter(a => !a.passed)) {
            console.log(chalk.red(`    - ${assertion.message}`));
          }
          if (test.error) {
            console.log(chalk.red(`    Error: ${test.error}`));
          }
        }
      }

      console.log('');
      console.log(`  ${chalk.green(result.passed + ' passed')}, ${chalk.red(result.failed + ' failed')}, ${chalk.dim(result.skipped + ' skipped')}`);
      console.log('');
    }

    // Generate report
    if (options.reporter === 'junit') {
      const report = generateJunitReport(results);
      if (options.output) {
        writeFileSync(options.output, report);
        console.log(chalk.green(`JUnit report saved to ${options.output}`));
      } else {
        console.log(report);
      }
    } else if (options.reporter === 'json') {
      const report = JSON.stringify(results, null, 2);
      if (options.output) {
        writeFileSync(options.output, report);
        console.log(chalk.green(`JSON report saved to ${options.output}`));
      } else {
        console.log(report);
      }
    }

    // Exit with error code if any tests failed
    const totalFailed = results.reduce((sum, r) => sum + r.failed, 0);
    process.exit(totalFailed > 0 ? 1 : 0);
  });

// Init command
program
  .command('init')
  .description('Create a sample test suite file')
  .option('-o, --output <file>', 'Output file', 'tests/agent.test.yaml')
  .action((options) => {
    const sampleSuite = `name: Agent Behavioral Tests
description: Example test suite for agent behavior validation

setup:
  model: gpt-4
  base_url: https://api.openai.com

tests:
  - name: Should greet the user
    session: ./recordings/greeting-session.json
    assertions:
      - type: content_contains
        turn: 0
        value: "hello"
        message: Response should contain a greeting

  - name: Should use search tool for questions
    session: ./recordings/search-session.json
    assertions:
      - type: tool_called
        turn: any
        value: search
        message: Should call the search tool

  - name: Should not hallucinate URLs
    session: ./recordings/url-session.json
    assertions:
      - type: content_not_contains
        value: "example.com"
        message: Should not contain placeholder URLs

  - name: Should provide structured output
    session: ./recordings/structured-session.json
    assertions:
      - type: finish_reason
        turn: last
        value: stop
        message: Should finish normally
`;

    const dir = options.output.split('/').slice(0, -1).join('/');
    if (dir && !existsSync(dir)) {
      const { mkdirSync } = require('fs');
      mkdirSync(dir, { recursive: true });
    }

    writeFileSync(options.output, sampleSuite);
    console.log(chalk.green(`Created sample test suite: ${options.output}`));
    console.log('');
    console.log('Next steps:');
    console.log('  1. Record some sessions: agent-replay record');
    console.log('  2. Update the session paths in the test file');
    console.log('  3. Run tests: agent-replay test tests/*.yaml');
  });

// Info command
program
  .command('info <session>')
  .description('Show information about a recorded session')
  .action((sessionPath) => {
    if (!existsSync(sessionPath)) {
      console.error(chalk.red(`Session file not found: ${sessionPath}`));
      process.exit(1);
    }

    const session: Session = JSON.parse(readFileSync(sessionPath, 'utf-8'));

    console.log(chalk.blue('Session Information:'));
    console.log(`  ID: ${session.id}`);
    console.log(`  Name: ${session.name ?? '(unnamed)'}`);
    console.log(`  Recorded: ${session.recorded_at}`);
    console.log(`  Provider: ${session.provider}`);
    console.log(`  Base URL: ${session.base_url ?? '(default)'}`);
    console.log(`  Turns: ${session.turns.length}`);
    console.log('');

    if (session.turns.length > 0) {
      const totalTokens = session.turns.reduce((sum, t) => sum + (t.response.usage?.total_tokens ?? 0), 0);
      const avgLatency = session.turns.reduce((sum, t) => sum + t.latency_ms, 0) / session.turns.length;
      const models = [...new Set(session.turns.map(t => t.request.model))];

      console.log('Statistics:');
      console.log(`  Total tokens: ${totalTokens}`);
      console.log(`  Avg latency: ${Math.round(avgLatency)}ms`);
      console.log(`  Models: ${models.join(', ')}`);
      console.log('');

      console.log('Turn Summary:');
      for (const turn of session.turns.slice(0, 10)) {
        const msg = turn.response.choices[0]?.message;
        const preview = msg?.content?.slice(0, 50) ?? '(tool call)';
        const tools = msg?.tool_calls?.map(tc => tc.function.name).join(', ');
        console.log(`  [${turn.index}] ${preview}${preview.length >= 50 ? '...' : ''}`);
        if (tools) {
          console.log(chalk.dim(`      Tools: ${tools}`));
        }
      }

      if (session.turns.length > 10) {
        console.log(chalk.dim(`  ... and ${session.turns.length - 10} more turns`));
      }
    }
  });

program.parse();
