// 站点离线推送能力探测（客户端侧）。
//
// 背景：壳（Android WebView）的离线兜底预约走站点 /api/push/jobs。如果站点
// 部署时没配 SUPABASE_SERVICE_ROLE_KEY，该接口一律返回 503；但客户端因为
// isShellEnvironment() 恒为 true，仍照样发请求，导致 [PushBailout] 503 警告刷屏。
//
// 这里用只读的 /api/push/selfcheck?probe=0 探测「站点是否具备离线推送能力」：
// 站点未配置时该接口返回 { ok:false, steps:[{ key:"site", status:"fail" }] }，
// 与 503 的根因（getSupabaseServerConfig() 为 null）一一对应。结果带时间戳缓存
// 到 localStorage，bailoutEnabled 在壳环境下只在缓存为可用时才放行，从源头不发起
// 注定失败的请求。探测本身不发通知、不需要密钥、失败也不报警。

import { resetCloudBreaker } from "./cloud-circuit-breaker";

const CACHE_KEY = "site_push_available_v1";
// 成功结果缓存 1 小时：站点配置不会频繁变动，避免每次启动/每次 arm 都打接口。
const CACHE_TTL_MS = 60 * 60 * 1000;
// 探测失败（网络异常等）只缓存 5 分钟，尽快重试，防止短暂断网后长期判死。
const PROBE_FAILURE_BACKOFF_MS = 5 * 60 * 1000;

type ProbeCache = { available: boolean; probedAt: number; failed?: boolean };

// 进程内同步快照：启动后尽快填，使 bailoutEnabled 的同步读不必每次解析 localStorage。
let inMemory: boolean | null = null;
let probing: Promise<void> | null = null;

function readCache(): ProbeCache | null {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<ProbeCache>;
        if (typeof parsed.available !== "boolean" || typeof parsed.probedAt !== "number") return null;
        return { available: parsed.available, probedAt: parsed.probedAt, failed: parsed.failed === true };
    } catch {
        return null;
    }
}

function writeCache(cache: ProbeCache): void {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch {
        /* 存不进去就退化为仅内存态，不影响功能 */
    }
    inMemory = cache.available;
}

function cacheFresh(cache: ProbeCache | null): boolean {
    if (!cache) return false;
    const ttl = cache.failed ? PROBE_FAILURE_BACKOFF_MS : CACHE_TTL_MS;
    return Date.now() - cache.probedAt < ttl;
}

/**
 * 同步读取缓存的站点能力。
 *
 * - 有新鲜缓存 → 直接返回缓存值；
 * - 无缓存 / 缓存过期 → 触发一次异步探测（不阻塞当前调用），返回上一次已知结果；
 *   没有任何已知结果时默认 false（保守：宁可不发预约，也不发注定 503 的请求）。
 *
 * 兜底预约不是即时强需求，探测完成前的短暂空窗可接受；缓存写好后 1 小时内都命中。
 */
export function isSitePushAvailableCached(): boolean {
    const cache = inMemory === null ? readCache() : null;
    if (cache) inMemory = cache.available;
    if (!cacheFresh(inMemory === null ? null : readCache())) {
        // 惰性刷新：过期或缺缓存时后台探一次，当前调用仍返回已知值。
        void probeSitePushAvailability();
    }
    return inMemory === true;
}

/**
 * 主动探测并刷新缓存。force=true 忽略 TTL（启动预热 / 用户手动重试时用）。
 * 探测成功且站点从「不可用」翻转为「可用」时，顺手清掉 push 通道的熔断状态——
 * 否则之前 503 累积触发的 paused 会让 pushJobsFetch 永远短路，站点修好也发不出去。
 */
export async function probeSitePushAvailability(force = false): Promise<boolean> {
    if (probing) {
        await probing;
        return inMemory === true;
    }
    if (!force && cacheFresh(readCache())) {
        inMemory = readCache()?.available ?? inMemory;
        return inMemory === true;
    }

    probing = (async () => {
        const previous = readCache()?.available;
        try {
            const res = await fetch("/api/push/selfcheck?probe=0", {
                credentials: "include",
                cache: "no-store",
            });
            const data = await res.json().catch(() => null) as
                | { ok?: unknown; steps?: Array<{ key?: string; status?: string }> }
                | null;
            // 精确对应 503 根因：站点 Supabase 配置段通过才算具备能力。
            // 不用整体 ok——账号/订阅未就绪也会让 ok 为 false，但那是用户态问题，
            // 站点接口本身不会 503，arm* 里的订阅门控会另行处理。
            const siteStep = Array.isArray(data?.steps)
                ? data.steps.find(step => step?.key === "site")
                : undefined;
            const available = siteStep
                ? siteStep.status === "ok"
                : data?.ok === true;
            writeCache({ available, probedAt: Date.now(), failed: false });
            if (!previous && available) resetCloudBreaker("push");
        } catch {
            // 网络错误：保留上次已知值，只标记失败以启用更短的重试间隔。
            writeCache({ available: previous ?? false, probedAt: Date.now(), failed: true });
        }
    })();
    try {
        await probing;
    } finally {
        probing = null;
    }
    return inMemory === true;
}
