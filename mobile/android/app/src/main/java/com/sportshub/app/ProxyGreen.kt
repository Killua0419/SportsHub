package com.sportshub.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/**
 * 绿台记 SnookerGreen（中文斯诺克互补源，SSR HTML 解析）。
 * 复刻 PC 端 proxy/server.js 中 green 段：站点为 Next.js SSR，无公开业务 JSON，
 * 数据嵌在 self.__next_f 的 RSC 序列化串里；抓页面 HTML 后合并 RSC 串，按已知键容错抽取。
 * 仅取公开免费数据，不带登录态。
 * 接入范围：⑨球员榜、⑥局级比分与单杆、⑤本场统计、⑩交手与赛季/生涯统计；不接名单阵容/点位。
 */
object ProxyGreen {

    private val GREEN_BASE = ProxyCore.UPSTREAM["greenBase"]!!

    private val PUSH_RE = Regex("""self\.__next_f\.push\(\[\d+,("(?:[^"\\]|\\.)*"|null)\]\)""")

    /* ----------------------------- RSC 串合并与配平抽取 ----------------------------- */

    /** 解码 JSON 字符串字面量（Node JSON.parse 等价）：去首尾引号并反转义。 */
    private fun decodeJsonString(lit: String): String {
        var s = lit.trim()
        if (s == "null") return ""
        if (s.startsWith("\"") && s.endsWith("\"")) s = s.substring(1, s.length - 1)
        val sb = StringBuilder()
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (c == '\\' && i + 1 < s.length) {
                when (val n = s[i + 1]) {
                    '"' -> sb.append('"')
                    '\\' -> sb.append('\\')
                    '/' -> sb.append('/')
                    'n' -> sb.append('\n')
                    't' -> sb.append('\t')
                    'r' -> sb.append('\r')
                    'u' -> {
                        val hex = s.substring(i + 2, i + 6)
                        sb.append(hex.toIntOrNull(16)?.toChar() ?: '?')
                        i += 5
                    }
                    else -> sb.append(n)
                }
                i += 2
            } else {
                sb.append(c); i++
            }
        }
        return sb.toString()
    }

    /** 合并页面 RSC push 串为可检索文本。 */
    private fun rscBlob(html: String): String {
        val sb = StringBuilder()
        PUSH_RE.findAll(html).forEach { m ->
            val lit = m.groupValues[1]
            if (lit.isNotEmpty() && lit != "null") sb.append(decodeJsonString(lit))
        }
        return sb.toString()
    }

    /** 从 open 位置做括号配平，返回含括号的子串。 */
    private fun balanced(s: String, open: Int, openCh: Char, closeCh: Char): String? {
        var depth = 0; var inStr = false; var esc = false
        for (i in open until s.length) {
            val c = s[i]
            if (inStr) {
                if (esc) esc = false else if (c == '\\') esc = true else if (c == '"') inStr = false
                continue
            }
            when (c) {
                '"' -> inStr = true
                openCh -> depth++
                closeCh -> { depth--; if (depth == 0) return s.substring(open, i + 1) }
            }
        }
        return null
    }

    /** 抽取 blob 中 "key":[ ... ] 数组并解析；失败返回 null。 */
    private fun extractArray(blob: String, key: String): JSONArray? {
        val k = "\"$key\":["
        val i = blob.indexOf(k); if (i < 0) return null
        val open = blob.indexOf('[', i + k.length - 1)
        val sub = balanced(blob, open, '[', ']') ?: return null
        return try { JSONArray(sub) } catch (_: Throwable) { null }
    }

    /** 抽取 blob 中 "key":{ ... } 对象并解析；失败返回 null。 */
    private fun extractObject(blob: String, key: String): JSONObject? {
        val k = "\"$key\":{"
        val i = blob.indexOf(k); if (i < 0) return null
        val open = blob.indexOf('{', i + k.length - 1)
        val sub = balanced(blob, open, '{', '}') ?: return null
        return try { JSONObject(sub) } catch (_: Throwable) { null }
    }

    private fun pickStr(blob: String, k: String): String =
        Regex("""\"$k\":\"([^\"]*)\"""").find(blob)?.groupValues?.get(1) ?: ""

    private fun greenFetch(path: String): String =
        ProxyCore.cached("green:html:$path", ProxyCore.CACHE_TTL) {
            ProxyCore.fetchHtml(GREEN_BASE + path, "$GREEN_BASE/")
        }

    private fun statusOf(s: String): String = when {
        s == "live" -> "live"
        s == "finished" || s == "done" -> "done"
        else -> "upcoming"
    }

    private fun splitTime(iso: String): JSONObject {
        val o = JSONObject()
        if (iso.isBlank()) { o.put("dateRaw", ""); o.put("localTime", ""); o.put("utc8", ""); return o }
        o.put("dateRaw", if (iso.length >= 10) iso.substring(0, 10) else "")
        o.put("localTime", if (iso.length >= 16) iso.substring(11, 16) else "")
        o.put("utc8", iso)
        return o
    }

    /* ----------------------------- ⑨ 世界积分榜 ----------------------------- */

    fun rankings(): JSONArray {
        val html = greenFetch("/rankings")
        val rows = extractArray(rscBlob(html), "rows") ?: JSONArray()
        val out = JSONArray()
        for (i in 0 until rows.length()) {
            val r = rows.optJSONObject(i) ?: continue
            val name = r.optString("player_name", "—")
            if (name.isBlank() || name == "—") continue
            val photo = r.optString("photo_src", "")
            val logo = if (photo.isNotBlank()) GREEN_BASE + photo else ""
            val pts = ProxyCore.toNum(r.opt("points"))
            out.put(JSONObject().apply {
                put("rank", ProxyCore.toNum(r.opt("position")) ?: 0)
                put("name", name); put("abbr", ""); put("color", "#22D3EE"); put("logo", logo)
                put("nationality", r.optString("nationality", ""))
                put("externalId", r.optString("player_external_id", "").toString())
                put("win", JSONObject.NULL); put("lose", JSONObject.NULL)
                put("pct", if (pts != null) "£" + String.format(Locale.US, "%,d", pts) else "—")
                put("streak", "—")
            })
        }
        return out
    }

    /* ----------------------------- 首页近期场次 ----------------------------- */

    fun matches(): JSONArray {
        val html = greenFetch("/")
        val blob = rscBlob(html)
        val out = JSONArray()
        Regex("""\{[^{}]*"sport":"snooker"[^{}]*\}""").findAll(blob).forEach { m ->
            val row = try { JSONObject(m.value) } catch (_: Throwable) { return@forEach }
            val id = row.optString("id", "")
            val hn = row.optString("home_name", "")
            val an = row.optString("away_name", "")
            if (id.isBlank() || hn.isBlank() || an.isBlank()) return@forEach
            val t = splitTime(row.optString("start_at", ""))
            val status = statusOf(row.optString("status", ""))
            val score = JSONObject()
            if (status == "upcoming") {
                score.put("home", JSONObject.NULL); score.put("away", JSONObject.NULL)
            } else {
                score.put("home", row.opt("home_score") ?: JSONObject.NULL)
                score.put("away", row.opt("away_score") ?: JSONObject.NULL)
            }
            val home = JSONObject().apply {
                put("id", row.optString("home_player_external_id", "")); put("name", hn)
                put("abbr", ""); put("color", "#22D3EE"); put("logo", "")
            }
            val away = JSONObject().apply {
                put("id", row.optString("away_player_external_id", "")); put("name", an)
                put("abbr", ""); put("color", "#F472B6"); put("logo", "")
            }
            out.put(JSONObject().apply {
                put("id", "green-$id"); put("leagueId", "snooker"); put("sport", "billiards"); put("source", "green")
                put("status", status); put("dateKey", t.optString("dateRaw")); put("dateRaw", t.optString("dateRaw"))
                put("localTime", t.optString("localTime")); put("localTz", "Asia/Shanghai"); put("utc8", t.optString("utc8"))
                put("quarter", ""); put("clock", ""); put("eta", ""); put("tourney", row.optString("event_name", "")); put("venueCity", "")
                put("score", score); put("home", home); put("away", away)
                put("plays", JSONArray()); put("shots", JSONArray()); put("roster", JSONArray())
            })
        }
        return out
    }

    /* ----------------------------- ⑥ 局级比分解析 ----------------------------- */

    /** raw：`48-65 (A51); 59-30; ...`；H=home, A=away，括号内为单杆分值。 */
    private fun frames(raw: String): JSONArray {
        val out = JSONArray()
        raw.split(";").forEachIndexed { idx, segRaw ->
            val seg = segRaw.trim(); if (seg.isEmpty()) return@forEachIndexed
            val bm = Regex("""\(([AH])(\d+)\)""").find(seg)
            val core = Regex("""\s*\([^)]*\)""").replace(seg, "").trim()
            val sm = Regex("""^(\d+)\s*-\s*(\d+)""").find(core) ?: return@forEachIndexed
            val home = sm.groupValues[1].toIntOrNull() ?: return@forEachIndexed
            val away = sm.groupValues[2].toIntOrNull() ?: return@forEachIndexed
            val fr = JSONObject().apply { put("n", idx + 1); put("home", home); put("away", away) }
            if (bm != null) {
                fr.put("break", bm.groupValues[2].toIntOrNull() ?: JSONObject.NULL)
                fr.put("breakSide", if (bm.groupValues[1] == "H") "home" else "away")
            } else {
                fr.put("break", JSONObject.NULL); fr.put("breakSide", JSONObject.NULL)
            }
            out.put(fr)
        }
        return out
    }

    /* ----------------------------- 单场详情 ----------------------------- */

    fun match(uuid: String): JSONObject? {
        if (!Regex("^[0-9a-f-]{36}$", RegexOption.IGNORE_CASE).matches(uuid)) return null
        val html = greenFetch("/matches/$uuid")
        val blob = rscBlob(html)
        val raw = Regex(""""raw":"([^"]*)"""").find(blob)?.groupValues?.get(1) ?: ""
        val snapshot = extractObject(blob, "snapshot") ?: JSONObject()
        val homeStats = extractArray(blob, "homeStats") ?: JSONArray()
        val awayStats = extractArray(blob, "awayStats") ?: JSONArray()
        val h2hArr = extractArray(blob, "h2h") ?: JSONArray()

        val homeName = pickStr(blob, "homeName")
        val awayName = pickStr(blob, "awayName")
        val homeId = pickStr(blob, "homePlayerId")
        val awayId = pickStr(blob, "awayPlayerId")
        val event = pickStr(blob, "eventName")

        val ws = snapshot.optJSONObject("wst_match_stats") ?: JSONObject()
        val score = JSONObject()
        if (snapshot.has("home_score") && !snapshot.isNull("home_score")) {
            score.put("home", snapshot.opt("home_score")); score.put("away", snapshot.opt("away_score"))
        } else {
            score.put("home", JSONObject.NULL); score.put("away", JSONObject.NULL)
        }

        val h2h = JSONArray()
        for (i in 0 until h2hArr.length()) {
            val h = h2hArr.optJSONObject(i) ?: continue
            h2h.put(JSONObject().apply {
                put("date", h.optString("start_at", "").take(10))
                put("home", h.optString("home_name", "")); put("away", h.optString("away_name", ""))
                put("score", "${h.opt("home_score")} : ${h.opt("away_score")}")
                put("event", h.optString("event_name", ""))
            })
        }

        return JSONObject().apply {
            put("id", "green-$uuid")
            put("status", statusOf(snapshot.optString("status", "")))
            put("startAt", snapshot.optString("start_at", ""))
            put("bestOf", if (snapshot.has("best_of") && !snapshot.isNull("best_of")) snapshot.opt("best_of") else JSONObject.NULL)
            put("homeName", homeName); put("awayName", awayName)
            put("homeId", homeId); put("awayId", awayId); put("event", event)
            put("score", score); put("frames", frames(raw))
            put("matchStats", JSONObject().apply {
                put("home", ws.optJSONObject("home") ?: JSONObject())
                put("away", ws.optJSONObject("away") ?: JSONObject())
            })
            put("seasons", JSONObject().apply { put("home", homeStats); put("away", awayStats) })
            put("h2h", h2h)
        }
    }
}
