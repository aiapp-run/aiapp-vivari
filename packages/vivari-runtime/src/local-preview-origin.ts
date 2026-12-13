export const LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL = 'same-origin'

export function resolveLocalVivariPreviewOrigin(previewOrigin: string, servingOrigin: string): string {
  return previewOrigin === LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL ? servingOrigin : previewOrigin
}
