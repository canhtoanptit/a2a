import type { AgentCard } from '@a2a-js/sdk';
import path from 'node:path';
import { JSONRPC_PATH, REST_PATH } from '../shared/protocol.js';
import type { WorkerConfig } from './config.js';

export const AGENT_VERSION = '0.1.0';

export function buildAgentCard(cfg: WorkerConfig, baseUrl: string): AgentCard {
  const repoName = path.basename(cfg.repo);
  return {
    name: cfg.name,
    description:
      `Claude Code worker running in the ${repoName} repository. Accepts delegated engineering tasks ` +
      '(investigation, code changes, reviews, docs) and streams progress while it works. ' +
      `If the worker cannot proceed it moves the task to input-required with a question; reply on the same task to continue.`,
    supportedInterfaces: [
      { url: `${baseUrl}${JSONRPC_PATH}`, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' },
      { url: `${baseUrl}${REST_PATH}`, protocolBinding: 'HTTP+JSON', tenant: '', protocolVersion: '1.0' },
    ],
    provider: { organization: 'local-a2a', url: '' },
    version: AGENT_VERSION,
    capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
    securitySchemes: {
      bearer: {
        scheme: {
          $case: 'httpAuthSecurityScheme',
          value: { description: 'Pre-shared token from `a2a-worker pair`', scheme: 'Bearer', bearerFormat: 'opaque' },
        },
      },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      {
        id: 'repo-task',
        name: `Work in ${repoName}`,
        description:
          `Runs a Claude Code session in ${repoName} with full repository context (CLAUDE.md, skills, git history). ` +
          'Good for: finding where something is implemented, explaining flows, making focused code or doc changes, ' +
          'reviewing diffs, and running the repo’s scripts.',
        tags: ['code', 'investigation', 'claude-code', repoName],
        examples: [
          'Which module handles authentication, and where is the retry logic?',
          'Summarise what changed in the last 10 commits.',
          'Update the README section on local setup to match the current Makefile targets.',
        ],
        inputModes: [],
        outputModes: [],
        securityRequirements: [],
      },
    ],
    signatures: [],
  };
}
