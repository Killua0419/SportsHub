package com.sportshub.app

import org.json.JSONArray
import org.json.JSONObject

/** 直播吧 / 斯诺克 WST / 懂球帝适配器。 */
object ProxyOther {

    /* ============================== 直播吧（JSON） ============================== */

    private val ZB_RANK_MAP = mapOf("得分" to "pts", "篮板" to "reb", "助攻" to "ast", "抢断" to "stl", "盖帽" to "blk")

    private fun zbStandings(j: JSONObject): JSONArray {
        val groups = j.optJSONObject("data")?.optJSONObject("paihang")?.optJSONArray("list") ?: JSONArray()
        val out = JSONArray()
        for (g in 0 until groups.length()) {
            val group = groups.optJSONObject(g) ?: continue
            val teams = group.optJSONArray("teams") ?: continue
            for (t in 0 until teams.length()) {
                val team = teams.optJSONObject(t) ?: continue
                out.put(JSONObject().apply {
                    put("rank", ProxyCore.toNum(team.opt("排名")) ?: 0)
                    put("name", ProxyCore.optStr(team, "球队"))
                    put("abbr", "")
                    put("color", "#22D3EE")
                    put("win", ProxyCore.toNum(team.opt("胜")) ?: 0)
                    put("lose", ProxyCore.toNum(team.opt("负")) ?: 0)
                    put("pct", if (!team.isNull("胜率")) team.optString("胜率", "") + "%" else "—")
                    put("streak", team.optString("连续成绩", "—"))
                    put("group", group.optString("displayConference", ""))
                })
            }
        }
        return out
    }

    private fun zbRankings(j: JSONObject): JSONObject {
        val leader = j.optJSONObject("data")?.optJSONObject("dailyplayerleader") ?: JSONObject()
        val data = leader.optJSONObject("data") ?: JSONObject()
        val out = JSONObject()
        data.keys().forEach { zh ->
            val k = ZB_RANK_MAP[zh] ?: return@forEach
            val arr = data.optJSONArray(zh) ?: JSONArray()
            val list = JSONArray()
            for (i in 0 until arr.length()) {
                val p = arr.optJSONObject(i) ?: continue
                val name = ProxyCore.optStr(p, "playerName")
                if (name == "—") continue
                val raw = p.opt("value")?.toString() ?: "—"
                val valStr = Regex("[^\\d.\\-]").replace(raw, "").ifBlank { "—" }
                list.put(JSONObject().apply {
                    put("name", name); put("en", ""); put("team", p.optString("teamName", "")); put("val", valStr)
                })
            }
            out.put(k, list)
        }
        return out
    }

    fun zbLeague(lid: String): JSONObject {
        if (lid !in ProxyCore.ZB_BASKET) return JSONObject().apply {
            put("standings", JSONArray()); put("schedule", JSONArray()); put("rankings", JSONObject())
        }
        var standings = JSONArray()
        val rankings = JSONObject()
        try {
            val j = ProxyCore.cached("zb:rank", ProxyCore.CACHE_TTL) {
                ProxyCore.fetchJson(ProxyCore.UPSTREAM["zbRank"]!!, "https://www.zhibo8.cc/")
            }
            standings = zbStandings(j)
        } catch (_: Throwable) { }
        try {
            val j = ProxyCore.cached("zb:top", ProxyCore.CACHE_TTL) {
                ProxyCore.fetchJson(ProxyCore.UPSTREAM["zbTop"]!!, "https://www.zhibo8.cc/")
            }
            val r = zbRankings(j)
            r.keys().forEach { rankings.put(it, r.optJSONArray(it) ?: JSONArray()) }
        } catch (_: Throwable) { }
        return JSONObject().apply {
            put("standings", standings); put("schedule", JSONArray()); put("rankings", rankings)
        }
    }

    /* ---------- CBA 动作流兜底：直播吧首页找场 → 文字直播缓存 → 回合动作流 ---------- */

    private val ZB_ALIAS = mapOf(
        "北京控股" to listOf("北控", "北京紫禁勇士", "北京控股"),
        "北控" to listOf("北控", "北京紫禁勇士", "北京控股"),
        "北京紫禁勇士" to listOf("北控", "北京紫禁勇士", "北京控股")
    )

    private fun zbNormName(n: String?): String = (n ?: "")
        .replace(Regex("\\s+"), "")
        .replace(Regex("(俱乐部|篮球队|男篮|队)$"), "")

    private fun zbAliases(name: String): List<String> {
        val k = zbNormName(name)
        val head = if (k.length >= 2) k.substring(0, 2) else ""
        val base = ZB_ALIAS[name] ?: ZB_ALIAS[k]
            ?: listOfNotNull(name.ifBlank { null }, k.ifBlank { null }, head.ifBlank { null })
        return base.distinct()
    }

    private fun zbNameHit(text: String?, name: String): Boolean {
        if (text.isNullOrBlank() || name.isBlank()) return false
        return zbAliases(name).any { a -> a.isNotBlank() && text.contains(a) }
    }

    /* 桌面首页 SSR 内嵌 recordData：近 2-3 天赛程（saishi_id + 主客队 + 标签） */
    private fun zbMatchList(): List<JSONObject> {
        val arr = ProxyCore.cached("zb:matchlist", ProxyCore.CACHE_TTL) {
            ProxyCore.fetchHtml(ProxyCore.UPSTREAM["zbHome"]!!, "https://www.zhibo8.cc/")
        }
        val m = Regex("var recordData = (\\[[\\s\\S]*?\\]);").find(arr) ?: return emptyList()
        val jsonArr = try { JSONArray(m.groupValues[1]) } catch (_: Throwable) { return emptyList() }
        val out = mutableListOf<JSONObject>()
        for (i in 0 until jsonArr.length()) {
            val x = jsonArr.optJSONObject(i) ?: continue
            val sid = x.optString("saishi_id", "")
            if (sid.isBlank()) continue
            val home = x.optJSONObject("left_team")?.optString("name", "") ?: ""
            val away = x.optJSONObject("right_team")?.optString("name", "") ?: ""
            out.add(JSONObject().apply {
                put("sid", sid); put("home", home); put("away", away)
                put("labels", x.optJSONArray("labels") ?: JSONArray())
            })
        }
        return out
    }

    /* 按主客队名在直播吧赛程中定位 saishi_id（宽松包含 + 别名 + 标签兜底） */
    private fun zbFindGame(homeName: String, awayName: String): String? {
        val list = zbMatchList()
        fun hit(x: JSONObject, h: String, a: String): Boolean {
            val labels = x.optJSONArray("labels") ?: JSONArray()
            val labelText = (0 until labels.length()).joinToString(" ") { labels.optString(it) }
            return (zbNameHit(x.optString("home", ""), h) || zbNameHit(labelText, h)) &&
                (zbNameHit(x.optString("away", ""), a) || zbNameHit(labelText, a))
        }
        val direct = list.find { hit(it, homeName, awayName) }
            ?: list.find { hit(it, awayName, homeName) }
        return direct?.optString("sid")
    }

    private fun zbPeriod(pidText: String?): Int {
        val m = Regex("第\\s*(\\d)\\s*节").find(pidText ?: "")
        if (m != null) return m.groupValues[1].toIntOrNull() ?: 1
        if (Regex("比赛结束|完赛").containsMatchIn(pidText ?: "")) return 4
        return 1
    }

    /* 球迷引用弹幕：@昵称：提问 —— 主播回复，混入回合流噪声大，剔除 */
    private fun zbIsCommentary(text: String?): Boolean =
        Regex("@\\S{1,12}：[\\s\\S]*——").containsMatchIn(text ?: "")

    /* 赛后双方球员数据汇总长串（多人 分/板/助），不属于回合事件 */
    private fun zbIsSummary(text: String?): Boolean {
        val t = text ?: ""
        val stat = Regex("\\d+分").findAll(t).count()
        return t.length > 40 && stat >= 2
    }

    private fun zbPlayResult(text: String): String = when {
        text.contains("暂停") -> "timeout"
        text.contains("换人") || text.contains("换下") || text.contains("换上") -> "sub"
        text.contains("犯规") -> "foul"
        text.contains("失误") -> "turnover"
        text.contains("断下") || text.contains("抢断") -> "steal"
        Regex("走步|三秒|24秒|8秒|5秒|出界|违例").containsMatchIn(text) -> "violation"
        text.contains("助攻") -> "assist"
        text.contains("篮板") -> "rebound"
        text.contains("不中") || text.contains("未进") || text.contains("打铁") -> "miss"
        text.contains("命中") || text.contains("得分") || text.contains("罚中") || text.contains("进球") || text.contains("入网") -> "made"
        else -> "other"
    }

    private fun mapZbPlay(x: JSONObject, homeName: String, awayName: String): JSONObject {
        val text = x.optString("live_text", "").trim()
        val hs = if (!x.isNull("home_score")) x.optString("home_score", "")
            else x.optJSONObject("left")?.optString("score", "") ?: ""
        val vs = if (!x.isNull("visit_score")) x.optString("visit_score", "")
            else x.optJSONObject("right")?.optString("score", "") ?: ""
        val side = when {
            zbNameHit(text, homeName) -> "home"
            zbNameHit(text, awayName) -> "away"
            else -> ""
        }
        val score = if (hs.isNotBlank() && vs.isNotBlank()) "$hs:$vs" else ""
        return JSONObject().apply {
            put("period", zbPeriod(x.optString("pid_text", "")))
            put("clock", x.optString("live_ptime", ""))
            put("desc", text); put("descZh", text)
            put("type", "zb"); put("result", zbPlayResult(text)); put("side", side)
            put("scoreValue", 0)
            put("scoringPlay", Regex("命中|得分|罚中|入网|勾手得分|抛投得分|上篮得分|扣篮|三分命中").containsMatchIn(text))
            put("shootingPlay", Regex("跳投|上篮|扣篮|三分|两分|罚球|投篮|抛投|勾手").containsMatchIn(text))
            put("score", score)
            put("actor", JSONObject.NULL)
        }
    }

    private fun fetchJsonArray(url: String, referer: String?): JSONArray {
        val r = ProxyCore.httpGet(url, referer)
        if (r.status !in 200..299) return JSONArray()
        return try { JSONArray(r.body) } catch (_: Throwable) { JSONArray() }
    }

    /* 文字直播缓存：lit_page_2/{页码}.htm，每页 2 条，页码 2,4,...,max_sid */
    private fun zbEvents(sid: String): JSONArray {
        val plays = JSONArray()
        try {
            val meta = try {
                ProxyCore.fetchJson(ProxyCore.UPSTREAM["zbLive"]!! + "/livetext/data/cache/livetext/$sid/0/max_sid.json", "https://m.zhibo8.com/")
            } catch (_: Throwable) { null }
            val maxSid = ProxyCore.toNum(meta?.opt("max_sid")) ?: 0
            if (maxSid <= 0) return plays
            val pages = (2..maxSid step 2).toList()
            val pool = java.util.concurrent.Executors.newFixedThreadPool(8)
            try {
                val futures = pages.map { p ->
                    pool.submit<JSONArray> {
                        try { fetchJsonArray(ProxyCore.UPSTREAM["zbLive"]!! + "/livetext/data/cache/livetext/$sid/0/lit_page_2/$p.htm", "https://m.zhibo8.com/") }
                        catch (_: Throwable) { JSONArray() }
                    }
                }
                futures.forEach { f ->
                    val arr = f.get()
                    for (i in 0 until arr.length()) {
                        val x = arr.optJSONObject(i) ?: continue
                        val t = x.optString("live_text", "")
                        if (!zbIsCommentary(t) && !zbIsSummary(t)) plays.put(x)
                    }
                }
            } finally { pool.shutdown() }
        } catch (_: Throwable) { }
        return plays
    }

    /** CBA 官网事件流为空时的直播吧兜底动作流；找不到场次或无事件时返回空数组。 */
    fun zbFallbackPlays(homeName: String, awayName: String): JSONArray {
        val out = JSONArray()
        try {
            val sid = zbFindGame(homeName, awayName) ?: return out
            val raw = zbEvents(sid)
            for (i in 0 until raw.length()) {
                raw.optJSONObject(i)?.let { out.put(mapZbPlay(it, homeName, awayName)) }
            }
        } catch (_: Throwable) { }
        return out
    }

    /* ============================== 斯诺克 WST ============================== */

    private fun wstName(p: JSONObject?): String {
        val fn = p?.optString("customFirstName")?.ifBlank { p.optString("firstName", "") } ?: ""
        val sn = p?.optString("customSurname")?.ifBlank { p.optString("surname", "") } ?: ""
        return listOf(fn, sn).filter { it.isNotBlank() }.joinToString(" ")
    }

    private fun wstLogo(p: JSONObject?): String {
        val prof = p?.optJSONObject("media")?.optString("profile", "") ?: ""
        if (prof.isBlank()) return ""
        val base = if (Regex("\\.(png|jpg|jpeg|webp)$", RegexOption.IGNORE_CASE).containsMatchIn(prof)) prof else "$prof.png"
        return ProxyCore.UPSTREAM["wstImg"]!! + base
    }

    private fun wstAbbr(p: JSONObject?): String {
        val sn = Regex("[^A-Za-z]").replace(p?.optString("surname", "") ?: "", "")
        return sn.take(3).uppercase()
    }

    private fun wstStatus(a: JSONObject?): String {
        val st = (a?.optString("status", "") ?: "").lowercase()
        return when {
            Regex("progress|live|playing|ongoing").containsMatchIn(st) -> "live"
            Regex("complete|finish|done|won|played").containsMatchIn(st) -> "done"
            else -> "upcoming"
        }
    }

    private fun mapWstMatch(a: JSONObject?): JSONObject? {
        a ?: return null
        val at = a.optJSONObject("attributes") ?: a
        val home = at.optJSONObject("homePlayer") ?: JSONObject()
        val away = at.optJSONObject("awayPlayer") ?: JSONObject()
        val tny = at.optJSONObject("tournament") ?: JSONObject()
        val (dateKey, localTime, iso) = ProxyCore.wstLondonToBj(at.optString("startDateTime", ""))
        val status = wstStatus(at)
        val hs = if (at.has("homePlayerScore") && !at.isNull("homePlayerScore")) ProxyCore.toNum(at.opt("homePlayerScore")) else null
        val as_ = if (at.has("awayPlayerScore") && !at.isNull("awayPlayerScore")) ProxyCore.toNum(at.opt("awayPlayerScore")) else null
        val homeObj = JSONObject().apply {
            put("id", home.optString("playerID", ""))
            put("name", wstName(home))
            put("abbr", wstAbbr(home))
            put("color", "#22D3EE")
            put("logo", wstLogo(home))
        }
        val awayObj = JSONObject().apply {
            put("id", away.optString("playerID", ""))
            put("name", wstName(away))
            put("abbr", wstAbbr(away))
            put("color", "#F472B6")
            put("logo", wstLogo(away))
        }
        return JSONObject().apply {
            put("id", "snooker-" + a.optString("id"))
            put("leagueId", "snooker")
            put("sport", "billiards")
            put("source", "wst")
            put("status", status)
            put("dateKey", dateKey)
            put("localTime", localTime)
            put("localTz", "Asia/Shanghai")
            put("utc8", iso)
            put("quarter", ""); put("clock", ""); put("eta", "")
            put("tourney", tny.optString("name", ""))
            put("venueCity", tny.optString("city", ""))
            put("score", if (status == "upcoming") JSONObject().apply { put("home", JSONObject.NULL); put("away", JSONObject.NULL) }
                else JSONObject().apply { put("home", hs ?: JSONObject.NULL); put("away", as_ ?: JSONObject.NULL) })
            put("home", homeObj)
            put("away", awayObj)
            put("plays", JSONArray()); put("shots", JSONArray()); put("roster", JSONArray())
        }
    }

    fun wstGames(): JSONArray {
        val j = ProxyCore.cached("wst:matches", 3600 * 1000L) {
            ProxyCore.fetchJson(ProxyCore.UPSTREAM["wstMatches"]!!, "https://www.wst.tv/")
        }
        val out = JSONArray()
        j.optJSONArray("data")?.let {
            for (i in 0 until it.length()) mapWstMatch(it.optJSONObject(i))?.let { g -> out.put(g) }
        }
        return out
    }

    private fun wstStandings(rank: JSONObject?): JSONArray {
        val pos = rank?.optJSONObject("attributes")?.optJSONArray("positions") ?: JSONArray()
        val out = JSONArray()
        for (i in 0 until pos.length()) {
            val p = pos.optJSONObject(i) ?: continue
            val pl = p.optJSONObject("player") ?: JSONObject()
            out.put(JSONObject().apply {
                put("rank", ProxyCore.toNum(p.opt("position")) ?: 0)
                put("name", wstName(pl))
                put("abbr", wstAbbr(pl))
                put("color", "#22D3EE")
                put("logo", wstLogo(pl))
                put("win", JSONObject.NULL); put("lose", JSONObject.NULL)
                val money = if (p.has("prizeMoney") && !p.isNull("prizeMoney")) "£" + String.format(java.util.Locale.US, "%,d", ProxyCore.toNum(p.opt("prizeMoney")) ?: 0) else "—"
                put("pct", money)
                put("streak", "—")
            })
        }
        return out
    }

    fun wstLeague(): JSONObject {
        val rkRaw = try {
            ProxyCore.cached("wst:rankings", 12 * 3600 * 1000L) {
                ProxyCore.fetchJson(ProxyCore.UPSTREAM["wstRankings"]!!, "https://www.wst.tv/")
            }
        } catch (_: Throwable) { null }
        val games = try { wstGames() } catch (_: Throwable) { JSONArray() }
        val ranks = rkRaw?.optJSONArray("data") ?: JSONArray()
        var world: JSONObject? = null
        for (i in 0 until ranks.length()) {
            val r = ranks.optJSONObject(i) ?: continue
            if (Regex("world", RegexOption.IGNORE_CASE).containsMatchIn(r.optJSONObject("attributes")?.optString("name", "") ?: "")) { world = r; break }
        }
        if (world == null) world = ranks.optJSONObject(0)
        val wstRows = wstStandings(world)
        /* 榜单合并：绿台记中文/积分优先，WST 行补缺失球员；按名次排序去重 */
        val greenRows = try { ProxyGreen.rankings() } catch (_: Throwable) { JSONArray() }
        val seen = HashSet<String>()
        val merged = ArrayList<JSONObject>()
        fun addRow(row: JSONObject) {
            val k = row.optString("name", "").trim()
            if (k.isNotBlank() && seen.add(k)) merged.add(row)
        }
        for (i in 0 until greenRows.length()) greenRows.optJSONObject(i)?.let { addRow(it) }
        for (i in 0 until wstRows.length()) wstRows.optJSONObject(i)?.let { addRow(it) }
        merged.sortBy { ProxyCore.toNum(it.opt("rank")) ?: 9999 }
        val standings = JSONArray(); merged.forEach { standings.put(it) }
        val schedule = JSONArray()
        for (i in 0 until games.length()) {
            val g = games.getJSONObject(i)
            val home = g.optJSONObject("home") ?: JSONObject()
            val away = g.optJSONObject("away") ?: JSONObject()
            val scoreObj = g.optJSONObject("score")
            val sh = scorePart(scoreObj?.opt("home"))
            val sa = scorePart(scoreObj?.opt("away"))
            val score = if (g.optString("status") == "upcoming") "—" else "$sh : $sa"
            schedule.put(JSONObject().apply {
                put("date", g.optString("dateKey"))
                put("dateRaw", g.optString("dateKey"))
                put("utc8", g.optString("utc8"))
                put("localTime", g.optString("localTime", ""))
                put("localTz", g.optString("localTz", ""))
                put("home", home.optString("name"))
                put("away", away.optString("name"))
                put("tourney", g.optString("tourney", ""))
                put("city", g.optString("venueCity", ""))
                put("score", score)
                put("status", g.optString("status"))
            })
        }
        return JSONObject().apply {
            put("standings", standings); put("schedule", schedule); put("rankings", JSONObject())
        }
    }

    private fun scorePart(v: Any?): String = when (v) {
        null, JSONObject.NULL -> "—"
        else -> v.toString()
    }

    /* ============================== 懂球帝（SSR HTML 解析） ============================== */

    private fun htmlText(s: String?): String = (s ?: "")
        .replace(Regex("<[^>]+>"), "")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .trim()

    private fun dqStandings(html: String): JSONArray {
        val rows = Regex("<tr[^>]*dp-row[\\s\\S]*?</tr>").findAll(html).map { it.value }.toList()
        val out = JSONArray()
        rows.forEachIndexed { i, row ->
            val rank = Regex("dp-td--rank[^>]*>([^<]*)").find(row)?.groupValues?.get(1) ?: ""
            val name = Regex("dp-td--team[\\s\\S]*?dp-team-link[^>]*>([^<]*)").find(row)?.groupValues?.get(1) ?: ""
            val tds = Regex("dp-td(?:--[\\w-]+)?[^>]*>([\\s\\S]*?)</td>").findAll(row)
                .map { htmlText(it.groupValues[1]) }.toList()
            val win = tds.getOrNull(3) ?: ""
            val draw = tds.getOrNull(4) ?: ""
            val lose = tds.getOrNull(5) ?: ""
            val pts = tds.getOrNull(8) ?: ""
            val nameClean = htmlText(name)
            if (nameClean.isBlank() || nameClean == "—") return@forEachIndexed
            out.put(JSONObject().apply {
                put("rank", ProxyCore.toNum(rank) ?: (i + 1))
                put("name", nameClean)
                put("abbr", "")
                put("color", "#22D3EE")
                put("win", ProxyCore.toNum(win) ?: 0)
                put("draw", ProxyCore.toNum(draw) ?: 0)
                put("lose", ProxyCore.toNum(lose) ?: 0)
                put("pct", pts.ifBlank { "—" })
                put("streak", "—")
            })
        }
        return out
    }

    private fun dqRankings(html: String): JSONArray {
        val rows = Regex("<tr[^>]*dp-row[\\s\\S]*?</tr>").findAll(html).map { it.value }.toList()
        val out = JSONArray()
        rows.forEach { row ->
            val name = htmlText(Regex("dp-td--player[\\s\\S]*?dp-team-link[^>]*>([^<]*)").find(row)?.groupValues?.get(1) ?: "")
            val team = htmlText(Regex("dp-td--team[\\s\\S]*?dp-team-link[^>]*>([^<]*)").find(row)?.groupValues?.get(1) ?: "")
            val valStr = htmlText(Regex("dp-td--count[^>]*>([^<]*)").find(row)?.groupValues?.get(1) ?: "")
            if (name.isBlank() || name == "—") return@forEach
            out.put(JSONObject().apply { put("name", name); put("en", ""); put("team", team); put("val", valStr.ifBlank { "—" }) })
        }
        return out
    }

    fun dqLeague(lid: String): JSONObject {
        val cid = ProxyCore.DQ_CID[lid]
            ?: return JSONObject().apply { put("standings", JSONArray()); put("schedule", JSONArray()); put("rankings", JSONObject()) }
        var standings = JSONArray()
        try {
            val html = ProxyCore.cached("dq:st:$cid", ProxyCore.CACHE_TTL) {
                ProxyCore.fetchHtml("${ProxyCore.UPSTREAM["dqData"]}?cid=$cid&tab=standings")
            }
            standings = dqStandings(html)
        } catch (_: Throwable) { }
        val rankings = JSONObject()
        ProxyCore.DQ_PERSON_TYPE.forEach { (k, type) ->
            try {
                val html = ProxyCore.cached("dq:rk:$cid:$type", ProxyCore.CACHE_TTL) {
                    ProxyCore.fetchHtml("${ProxyCore.UPSTREAM["dqData"]}?cid=$cid&tab=person&type=$type")
                }
                val rows = dqRankings(html)
                if (rows.length() > 0) rankings.put(k, rows)
            } catch (_: Throwable) { }
        }
        return JSONObject().apply {
            put("standings", standings); put("schedule", JSONArray()); put("rankings", rankings)
        }
    }
}
