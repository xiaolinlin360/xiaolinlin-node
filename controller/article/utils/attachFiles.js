/** 把附件挂到文章上：先解绑这篇文章原有的，再绑定新的（前端每次都传全量列表） */
export const attachFiles = async (client, articleId, attachmentIds, user) => {
  // 作者只能新增自己未绑定的附件，允许保留当前文章已有的附件。
  if (user.permission === 2 && attachmentIds.length) {
    const files = await client.query(
      `SELECT id FROM files WHERE id = ANY($1::uuid[])
       AND (article_id = $2 OR (article_id IS NULL AND user_id = $3)) FOR UPDATE`,
      [attachmentIds, articleId, user.id]
    )
    if (files.rowCount !== new Set(attachmentIds).size) return false
  }
  await client.query('UPDATE files SET article_id = NULL WHERE article_id = $1;', [articleId])
  if (attachmentIds.length > 0) {
    await client.query('UPDATE files SET article_id = $1 WHERE id = ANY($2::uuid[]);', [
      articleId,
      attachmentIds,
    ])
  }
  return true
}
