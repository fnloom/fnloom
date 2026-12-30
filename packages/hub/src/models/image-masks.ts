/**
 * How an edit's mask reached the model (`ImageMaskUse`), from aeye's model data: each image model says what its
 * provider does with `ImageEditRequest.mask` (`ModelInfo.imageMask`, carried on the hub's model view): the mask itself
 * (`real`: OpenAI, Replicate's fill and inpainting models), described in words with the mask as a picture after it
 * (`described`: Gemini), or not sent (`dropped`: OpenRouter, Bedrock, the rest). A model aeye says nothing of (a
 * system's provider) is read as `dropped`.
 */
import type { ImageMaskUse, ModelInfo } from '@fnloom/core';

/** How a mask sent with an edit reaches `model` (the model that served it, as the hub lists it); `none` when no mask was sent. */
export function maskUseOf(model: Pick<ModelInfo, 'imageMask'> | undefined, masked: boolean): ImageMaskUse {
  if (!masked) return 'none';
  return model?.imageMask ?? 'dropped';
}

/** The model a provider served, among the hub's models: by its provider and id. */
export function servedModel<M extends Pick<ModelInfo, 'id' | 'provider'>>(models: readonly M[], provider: string, id: string): M | undefined {
  return models.find((model) => model.provider === provider && model.id === id);
}
