import { z } from 'zod'

/** 新建图库时标题和分组都必填 */
export const validateGalleryBody = (body = {}) => {
  const { title, subset_id } = body
  if (!title || !String(title).trim()) return '图库名称不能为空'
  if (String(title).length > 40) return '图库名称不能超过 40 个字符'
  if (!subset_id) return '请选择分组'
  return null
}

export const galleryUpdateFields = {
  id: z.guid('图库 id 格式不正确').describe('相册 id'),
  title: z
    .string('图库名称必须是字符串')
    .max(40, '图库名称不能超过 40 个字符')
    .trim()
    .min(1, '图库名称不能为空')
    .optional()
    .describe('新标题，不改则省略'),
  subset_id: z.guid('分组 id 格式不正确').optional().describe('新分组 id，不改则省略'),
}

export const galleryUpdateSchema = z
  .object({
    ...galleryUpdateFields,
    photo_ids: z.array(z.guid('照片 id 格式不正确'), '照片列表必须是数组').optional(),
  })
  .refine(
    ({ title, subset_id, photo_ids }) =>
      title !== undefined || subset_id !== undefined || photo_ids !== undefined,
    '请至少提供一项修改内容'
  )
