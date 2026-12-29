import { articleScope, visibleArticle } from '../../article/utils/access.js'

/** UUID 正则：用来判断 keyword 到底是在查 id，还是在查名字 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 根据 keyword 生成查询语句与参数（纯函数，便于单测）
 *
 * @param keyword 标签名或 id 的一部分
 * @param user 只统计当前用户可见的文章
 */
export const buildLabelsQuery = (keyword = '', user) => {
  const kw = String(keyword).trim()

  const values = articleScope(user)
  let where = ''
  if (kw) {
    const byId = UUID_RE.test(kw)
    where = `WHERE l.${byId ? 'id = $3' : 'label_name ILIKE $3'}`
    values.push(byId ? kw : `%${kw}%`)
  }

  return {
    sql: `
      SELECT l.id, l.label_name, l.created_at,
             COUNT(a.id) FILTER (WHERE ${visibleArticle})::int AS count
      FROM labels l
      LEFT JOIN article_label al ON al.label_id = l.id
      LEFT JOIN articles a ON a.id = al.article_id
      ${where}
      GROUP BY l.id
      ORDER BY l.id ASC;`,
    values,
  }
}
