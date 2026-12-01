import { useState } from 'react';
import type { ReviewerListResponse } from '@capability-hub/contracts/http';
import { useQuery } from '../../shared/api/use-query.js';
import { useHub } from '../../shared/context/HubContext.js';
import { cn } from '../../shared/styles/cn.js';
import { textBtnStyles } from '../../shared/styles/recipes.js';

/** 超过这个人数时折叠其余账号；只多出一位时全部显示。 */
const collapsedCount = 3;

/**
 * 能决定申请的账号，供提交者联系；名单只作展示，决定时服务端仍按当前授权校验。
 * `path` 为 null 时不请求；草稿预览可保留上一份名单，直到新结果返回。
 */
export function ReviewerList({
  path,
  keepPreviousData,
  className,
}: {
  path: string | null;
  keepPreviousData?: boolean;
  className?: string;
}) {
  const { refresh } = useHub();
  const { data, error } = useQuery<ReviewerListResponse>(path, refresh, { keepPreviousData });
  const [expanded, setExpanded] = useState(false);
  if (error) return <p className={className}>可审核名单加载失败：{error}</p>;
  if (!data) return null;
  if (!data.items.length)
    return <p className={className}>除你以外暂无可审核的账号，请联系平台管理员授予审核权限。</p>;
  const collapsible = data.items.length > collapsedCount + 1;
  const shown = collapsible && !expanded ? data.items.slice(0, collapsedCount) : data.items;
  return (
    <p className={className}>
      可审核：
      {shown.map(({ id, display_name, username }, index) => (
        <span key={id} className="inline-block max-w-full [overflow-wrap:anywhere]">
          {display_name === username ? username : `${display_name}（${username}）`}
          {index < shown.length - 1 && '、'}
        </span>
      ))}
      {collapsible && (
        <button
          type="button"
          className={cn(textBtnStyles, 'ml-1.5 py-0 text-[length:inherit]')}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起' : `+${data.items.length - collapsedCount}`}
        </button>
      )}
    </p>
  );
}
