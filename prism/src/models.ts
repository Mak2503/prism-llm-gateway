export const fixture = {
  model: 'prism-fixture',
  provider: 'fixture',
  contextTokens: 16_384,
  capabilities: ['text', 'streaming'],
  supportsTemperature: false,
};

export const fastModel = 'google/gemini-2.5-flash-lite';
export const complexModel = 'openai/gpt-4.1-mini';

const openRouterModels = [fastModel, complexModel].map((model) => ({
  model,
  provider: 'openrouter',
  contextTokens: 16_384, // Prism's local demo limit applies to both upstream models.
  capabilities: ['text', 'streaming'],
  supportsTemperature: true,
}));

export function availableModels(live: boolean) {
  return live ? [...openRouterModels, fixture] : [fixture];
}

export function selectModel(requested: string | undefined, live: boolean) {
  if (requested === fixture.model) return fixture;
  if (!requested) return live ? openRouterModels[0] : fixture;
  return live ? openRouterModels.find(({ model }) => model === requested) : undefined;
}
