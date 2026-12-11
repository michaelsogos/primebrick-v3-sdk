/**
 * Cerebellum Core Types
 * The "Motor System" of the AI Definitiva.
 * Manages planning, execution, and state persistence.
 */

export type ModelProvider = 'openai' | 'anthropic' | 'google' | 'local';

export interface Brain {
  id: string;
  provider: ModelProvider;
  model_name: string;
  capabilities: string[]; // e.g., ["vision", "reasoning", "tool_use"]
  cost_per_token: number;
  max_tokens: number;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  mcp_endpoint?: string | null;
  input_schema: Record<string, string>;
  output_schema: Record<string, string>;
  is_core: boolean;
}

export interface SessionState {
  session_id: string;
  user_id: string;
  context_buffer: string[]; // Recent turns
  active_plan_id?: string;
  variables: Record<string, any>; // Dynamic data extracted during session
  history: Array<{
    role: 'user' | 'assistant' | 'tool';
    content: string;
    tool_call?: string;
    tool_result?: string;
  }>;
}

export interface PlanningStep {
  id: string;
  description: string;
  action: string; // Skill ID or "thought"
  parameters: Record<string, any>;
  status: 'pending' | 'running' | 'completed' | 'failed';
  result?: string;
  verdict?: string;
}

export type CerebellumAction = 
  | { type: 'THOUGHT'; content: string }
  | { type: 'SKILL_CALL'; skill_id: string; params: Record<string, any> }
  | { type: 'RENDER'; component: string; props: Record<string, any> };
