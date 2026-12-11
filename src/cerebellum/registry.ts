import type { Brain, Skill } from './types.js';

/**
 * Brain Registry
 * Defines the cognitive capacities available to the system.
 */
export const BRAIN_REGISTRY: Record<string, Brain> = {
  'gpt-4o': {
    id: 'gpt-4o',
    provider: 'openai',
    model_name: 'gpt-4o',
    capabilities: ['vision', 'reasoning', 'tool_use', 'multilingual'],
    cost_per_token: 0.005,
    max_tokens: 16385,
  },
  'claude-3-5-sonnet': {
    id: 'claude-3-5-sonnet',
    provider: 'anthropic',
    model_name: 'claude-3-5-sonnet-20240620',
    capabilities: ['vision', 'reasoning', 'tool_use', 'coding'],
    cost_per_token: 0.003,
    max_tokens: 200000,
  },
  'gemma-4-12b-local': {
    id: 'gemma-4-12b-local',
    provider: 'local',
    model_name: 'gemma-4-12b-it-qat',
    capabilities: ['reasoning', 'tool_use'],
    cost_per_token: 0,
    max_tokens: 8192,
  },
};

/**
 * Skill Registry (MCP & Internal)
 * The motor capabilities of the Cerebellum.
 */
export const SKILL_REGISTRY: Record<string, Skill> = {
  'fetch_data': {
    id: 'fetch_data',
    name: 'Fetch Data',
    description: 'Retrieve data from internal services via MCP',
    mcp_endpoint: 'http://localhost:8080/mcp',
    input_schema: { query: 'string' },
    output_schema: { data: 'json' },
    is_core: true,
  },
  'create_client': {
    id: 'create_client',
    name: 'Create Client',
    description: 'Create a new client entity in the CRM',
    mcp_endpoint: 'http://localhost:8080/mcp',
    input_schema: { name: 'string', piva: 'string', mut_type: 'string' },
    output_schema: { id: 'string' },
    is_core: true,
  },
  'render_chart': {
    id: 'render_chart',
    name: 'Render Chart',
    description: 'Request a dynamic chart rendering',
    mcp_endpoint: null, // Internal UI skill
    input_schema: { type: 'string', data: 'json' },
    output_schema: { svg_path: 'string' },
    is_core: false,
  },
};
