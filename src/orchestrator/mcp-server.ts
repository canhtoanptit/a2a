#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './mcp-tools.js';

// stdout carries the MCP protocol; anything a library prints must go to stderr.
console.log = console.error;

await createMcpServer().connect(new StdioServerTransport());
