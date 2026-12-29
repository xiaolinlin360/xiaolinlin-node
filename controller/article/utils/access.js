// 文章查询和写入统一使用前两个参数。2 级仅匹配自己的文章，访客和只读用户仅能看已发布的。
export const articleScope = (user) => [user?.permission <= 1, user?.permission === 2 ? user.id : null]
export const editableArticle = '($1::boolean OR a.user_id = $2::uuid)'
export const visibleArticle = `(a.state OR ${editableArticle})`
