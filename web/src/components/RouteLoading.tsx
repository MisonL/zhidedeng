/**
 * 路由分片加载时的占位。
 *
 * 复用列表页那套 `.skeleton` 呼吸块，撑住 40vh 让分片到达时别整页跳。
 * 无障碍按既有约定来（`AsyncView` 的骨架用 aria-busy）：外层 `aria-busy="true"`
 * 说明这块还在更新，里面的呼吸块 aria-hidden 掉。名字用 aria-label 给（`status`
 * 这个角色的名字不从内容算，只写 sr-only 文本会导致 `getByRole('status', {name})`
 * 和无障碍树里都没有名字），sr-only 那句是给 live region 的兜底播报。
 */
export default function RouteLoading() {
  return (
    <div className="skeleton route-loading" role="status" aria-busy="true" aria-label="页面加载中">
      <span className="sr-only">页面加载中</span>
      <span className="skeleton-row" aria-hidden="true" />
      <span className="skeleton-row" aria-hidden="true" />
      <span className="skeleton-row" aria-hidden="true" />
    </div>
  );
}
