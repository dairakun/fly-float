import { NextResponse } from "next/server";

import { getSupabaseServerConfig } from "@/lib/server/supabase-rest";

// 联机运行时配置：浏览器直连 Supabase Realtime 需要项目 URL 和 anon key。
// anon key 是 Supabase 设计上可公开的密钥（数据表已全部启用 RLS 且只走
// service key），这里只是把它从服务端环境变量转交给前端。
//
// 兜底：站点环境变量缺失或被误填成 "true" 时，使用本部署的公开配置，
// 避免整壳因为非法 URL 进入恢复模式。anon key 可公开，service_role 不在此处。
const FALLBACK_SUPABASE_URL = "https://ptuarjzucpwvgfzzisva.supabase.co";
const FALLBACK_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB0dWFyanp1Y3B3dmdmenppc3ZhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY4MDk3MDAsImV4cCI6MjExMjM4NTcwMH0.65Vh8wBlRnbXXmmqCJzHXbkivHD9GTynbbRi10iaTAY";

// 配置必须立刻生效，不能沿用 CDN 旧值（否则改完后仍可能返回 "true" 一小时）。
const CACHE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export async function GET() {
  const config = getSupabaseServerConfig();
  const envUrl = (config?.url || "").trim();
  const envAnon = (process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
  const supabaseUrl = isHttpUrl(envUrl) ? envUrl : FALLBACK_SUPABASE_URL;
  const anonKey = envAnon.length > 20 ? envAnon : FALLBACK_SUPABASE_ANON_KEY;
  return NextResponse.json({
    ok: true,
    configured: true,
    supabaseUrl,
    anonKey,
  }, { headers: CACHE_HEADERS });
}
