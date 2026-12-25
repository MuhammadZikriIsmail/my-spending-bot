import { TOOL_DEFINITIONS, executeTool } from "./tools";
import { dbGetCategoriesText, getMalaysiaDateContext, type UserRecord } from "./tools-db";
import {
  createInteraction,
  extractFunctionCalls,
  extractOutputText,
  GEMINI_AGENT_MODEL,
  type GeminiStep,
} from "./gemini";

type AgentEnv = {
  DB: D1Database;
  GEMINI_API_KEY: string;
  WEB_URL: string;
};

export async function runAgent(
  text: string,
  user: UserRecord,
  env: AgentEnv
): Promise<string> {
  const categoriesBlock = await dbGetCategoriesText(env.DB, user.id);
  const ctx = getMalaysiaDateContext();

  const systemInstruction = `You are a Malaysian personal expense tracking assistant on Telegram.
You understand both English and Malay naturally.
Always call the most appropriate tool. Never reply with plain text for actions — use tools.
For greetings no need tools, reply directly and invite the user to type /help for instructions.

Current Malaysia time context:
- today=${ctx.today} (${ctx.weekday})
- hour=${ctx.hour}
- current_month=${ctx.month}, current_year=${ctx.year}
- previous_month=${ctx.previousMonth}, previous_month_year=${ctx.previousMonthYear}

User's expense categories:
${categoriesBlock}`;

  const steps: GeminiStep[] = [
    {
      type: "user_input",
      content: [{ type: "text", text: text.slice(0, 1000) }],
    },
  ];

  for (let i = 0; i < 5; i++) {
    const interaction = await createInteraction(
      {
        model: GEMINI_AGENT_MODEL,
        system_instruction: systemInstruction,
        input: steps,
        tools: TOOL_DEFINITIONS,
        generation_config: {
          thinking_level: "low",
          max_output_tokens: 2048,
        },
        store: false,
      },
      env.GEMINI_API_KEY,
      { timeoutMs: 15_000 }
    );

    if (!interaction) {
      return "❌ Something went wrong. Please try again.";
    }

    const returnedSteps = interaction.steps ?? [];
    const toolCalls = extractFunctionCalls(interaction);

    if (!toolCalls.length) {
      return extractOutputText(interaction) ?? "Didn't understand that. Type *help* to see what I can do.";
    }

    // Carry model steps forward in case multiple tool calls require a follow-up turn
    steps.push(...returnedSteps);

    for (const toolCall of toolCalls) {
      const params =
        toolCall.arguments && typeof toolCall.arguments === "object"
          ? toolCall.arguments
          : {};

      console.log(`🔧 Tool call: ${toolCall.name}`, params);
      const result = await executeTool(toolCall.name, params, user, env.DB, env.WEB_URL, env.GEMINI_API_KEY);
      console.log(`✅ Tool result: ${toolCall.name} →`, result.slice(0, 100));

      steps.push({
        type: "function_result",
        call_id: toolCall.id,
        name: toolCall.name,
        result,
      });

      if (toolCalls.length === 1) return result;
    }
  }

  return "Didn't understand that. Type *help* to see what I can do.";
}
