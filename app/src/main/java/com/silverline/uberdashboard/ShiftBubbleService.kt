package com.silverline.uberdashboard

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.time.LocalDate
import java.time.LocalTime
import kotlin.math.abs

/**
 * Shift state shared by the dashboard page and the floating bubble.
 * The page writes it through [MainActivity.OverlayBridge]; the bubble's +1 / Undo write the trip count here,
 * and the page adopts that count whenever it comes back to the front.
 */
object ShiftState {
    private const val PREFS = "shift_bubble"
    private fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun date(c: Context): String = prefs(c).getString("date", "") ?: ""
    fun active(c: Context): Boolean = prefs(c).getBoolean("active", false) && date(c) == LocalDate.now().toString()
    fun startTime(c: Context): String = prefs(c).getString("startTime", "") ?: ""
    fun trips(c: Context): Int = prefs(c).getInt("trips", 0)
    fun enabled(c: Context): Boolean = prefs(c).getBoolean("enabled", false)
    fun endRequested(c: Context): Boolean = prefs(c).getBoolean("endRequested", false)
    fun goalIsMoney(c: Context): Boolean = prefs(c).getString("goalType", "trips") == "money"
    fun goalTarget(c: Context): Float = prefs(c).getFloat("goalTarget", 0f)
    fun earnings(c: Context): Float = prefs(c).getFloat("earnings", 0f)

    /** 0..1 progress toward today's goal (trips, or earnings when the goal is money). */
    fun progress(c: Context): Float {
        val target = goalTarget(c)
        if (target <= 0f) return 0f
        val actual = if (goalIsMoney(c)) earnings(c) else trips(c).toFloat()
        return (actual / target).coerceIn(0f, 1f)
    }

    /** Short goal text for the badge, e.g. "8/20" or "$95/$200"; just the trip count when no goal is set. */
    fun badgeText(c: Context): String {
        val target = goalTarget(c)
        if (target <= 0f) return trips(c).toString()
        return if (goalIsMoney(c)) "$${earnings(c).toInt()}/$${target.toInt()}" else "${trips(c)}/${target.toInt()}"
    }

    fun setEnabled(c: Context, on: Boolean) = prefs(c).edit().putBoolean("enabled", on).apply()
    fun setEndRequested(c: Context, on: Boolean) = prefs(c).edit().putBoolean("endRequested", on).apply()

    fun setTrips(c: Context, n: Int) {
        prefs(c).edit().putInt("trips", n.coerceAtLeast(0)).putString("date", LocalDate.now().toString()).apply()
    }

    /** From the page: {date, active, startTime, trips}. */
    fun sync(c: Context, json: String) {
        val o = try { JSONObject(json) } catch (_: Exception) { return }
        prefs(c).edit()
            .putString("date", o.optString("date").take(10))
            .putBoolean("active", o.optBoolean("active"))
            .putString("startTime", o.optString("startTime").take(5))
            .putInt("trips", o.optInt("trips").coerceAtLeast(0))
            .putString("goalType", if (o.optString("goalType") == "money") "money" else "trips")
            .putFloat("goalTarget", o.optDouble("goalTarget", 0.0).toFloat().coerceAtLeast(0f))
            .putFloat("earnings", o.optDouble("earnings", 0.0).toFloat().coerceAtLeast(0f))
            .apply()
    }

    fun toJson(c: Context): String = JSONObject()
        .put("date", date(c))
        .put("active", active(c))
        .put("trips", trips(c))
        .put("endRequested", endRequested(c))
        .toString()

    fun canDraw(c: Context) = Settings.canDrawOverlays(c)
}

/** Circular progress ring drawn around the bubble's logo. */
class ProgressRing(context: Context) : View(context) {
    var progress = 0f
        set(v) { field = v.coerceIn(0f, 1f); invalidate() }
    private val stroke = 5 * context.resources.displayMetrics.density
    private val track = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = stroke; color = 0xFF1E3553.toInt() }
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = stroke; strokeCap = Paint.Cap.ROUND }
    private val box = RectF()
    override fun onDraw(canvas: Canvas) {
        val half = stroke / 2
        box.set(half, half, width - half, height - half)
        canvas.drawOval(box, track)
        // Green while working toward the goal, bright green once it's reached.
        fill.color = if (progress >= 1f) 0xFF72EA9A.toInt() else 0xFF38D26F.toInt()
        if (progress > 0f) canvas.drawArc(box, -90f, 360f * progress, false, fill)
    }
}

/** A small round, draggable "UD" bubble over other apps (such as Uber) while a shift is running. */
class ShiftBubbleService : Service() {
    private lateinit var wm: WindowManager
    private var root: LinearLayout? = null
    private var params: WindowManager.LayoutParams? = null
    private lateinit var summary: TextView
    private lateinit var badge: TextView
    private lateinit var ring: ProgressRing
    private lateinit var buttons: LinearLayout
    private val handler = Handler(Looper.getMainLooper())
    private val tick = object : Runnable {
        override fun run() {
            refreshViews()
            handler.postDelayed(this, 30_000)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        wm = getSystemService(WINDOW_SERVICE) as WindowManager
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startInForeground()
        if (!ShiftState.enabled(this) || !ShiftState.active(this) || !ShiftState.canDraw(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (root == null) addBubble()
        refreshViews()
        handler.removeCallbacks(tick)
        handler.postDelayed(tick, 30_000)
        return START_STICKY
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        root?.let { try { wm.removeView(it) } catch (_: Exception) {} }
        root = null
        super.onDestroy()
    }

    private fun startInForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "Shift bubble", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Keeps the floating trip counter running during a shift"
                }
            )
        }
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val notification: Notification = (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            Notification.Builder(this, CHANNEL) else @Suppress("DEPRECATION") Notification.Builder(this))
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("On shift")
            .setContentText(statusLine())
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun statusLine(): String {
        val t = ShiftState.trips(this)
        val target = ShiftState.goalTarget(this)
        val goal = when {
            target <= 0f -> "$t ${if (t == 1) "trip" else "trips"}"
            ShiftState.goalIsMoney(this) -> "$${ShiftState.earnings(this).toInt()} / $${target.toInt()} · $t ${if (t == 1) "trip" else "trips"}"
            else -> "$t / ${target.toInt()} trips"
        }
        val done = if (target > 0f && ShiftState.progress(this) >= 1f) " ✓" else ""
        return listOfNotNull(goal + done, elapsedText()).joinToString(" · ")
    }

    private fun elapsedText(): String? {
        val start = ShiftState.startTime(this)
        val parsed = try { LocalTime.parse(start) } catch (_: Exception) { return null }
        val now = LocalTime.now()
        var mins = now.hour * 60 + now.minute - (parsed.hour * 60 + parsed.minute)
        if (mins < 0) mins += 1440
        return "${mins / 60}h ${mins % 60}m"
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun pill(color: Int, stroke: Int) = GradientDrawable().apply {
        cornerRadius = dp(22).toFloat()
        setColor(color)
        setStroke(dp(1), stroke)
    }

    private fun button(label: String, bg: Int, onTap: () -> Unit) = TextView(this).apply {
        text = label
        setTextColor(0xFFFFFFFF.toInt())
        textSize = 15f
        typeface = Typeface.DEFAULT_BOLD
        gravity = Gravity.CENTER
        minWidth = dp(64)
        minHeight = dp(44)
        setPadding(dp(12), dp(8), dp(12), dp(8))
        background = pill(bg, bg)
        setOnClickListener { onTap() }
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ).apply { marginStart = dp(6) }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun addBubble() {
        // Collapsed: a round "UD" logo with a green trip-count badge, like Uber's own bubble.
        // Tap it to open a small panel with the shift summary and +1 / Undo / Open / End / Hide.
        val logo = TextView(this).apply {
            text = "UD"
            setTextColor(0xFFFFFFFF.toInt())
            textSize = 18f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                colors = intArrayOf(0xFF318CFF.toInt(), 0xFF0B1628.toInt())
                gradientType = GradientDrawable.LINEAR_GRADIENT
                orientation = GradientDrawable.Orientation.TL_BR
            }
            elevation = dp(6).toFloat()
            contentDescription = "Uber Dashboard shift bubble. Tap to open."
        }
        badge = TextView(this).apply {
            setTextColor(0xFF04140A.toInt())
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            minWidth = dp(22)
            setPadding(dp(5), 0, dp(5), 0)
            background = GradientDrawable().apply { cornerRadius = dp(11).toFloat(); setColor(0xFF72EA9A.toInt()); setStroke(dp(2), 0xFF050914.toInt()) }
            elevation = dp(8).toFloat()
        }
        ring = ProgressRing(this).apply { elevation = dp(6).toFloat() }
        val circle = FrameLayout(this).apply {
            val ringSize = dp(66)
            val logoSize = dp(52)
            addView(ring, FrameLayout.LayoutParams(ringSize, ringSize).apply { setMargins(dp(2), dp(8), dp(8), dp(2)) })
            addView(logo, FrameLayout.LayoutParams(logoSize, logoSize).apply { setMargins(dp(9), dp(15), dp(15), dp(9)) })
            addView(badge, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, dp(22), Gravity.TOP or Gravity.END))
        }
        summary = TextView(this).apply {
            setTextColor(0xFFFFFFFF.toInt())
            textSize = 15f
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dp(4), 0, 0, dp(6))
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(button("+1 Trip", 0xFF1C9A4C.toInt()) { changeTrips(1) })
            addView(button("Undo", 0xFF2A3D57.toInt()) { changeTrips(-1) })
        }
        val row2 = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(6), 0, 0)
            addView(button("Open app", 0xFF176FDB.toInt()) { openApp() })
            addView(button("End", 0xFFD63848.toInt()) { requestEnd() })
            addView(button("Hide", 0xFF2A3D57.toInt()) { hideForShift() })
        }
        buttons = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            background = pill(0xF20D1728.toInt(), 0xFF245994.toInt())
            setPadding(dp(10), dp(10), dp(10), dp(10))
            addView(summary)
            addView(row)
            addView(row2)
        }
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(circle)
            addView(buttons, LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = dp(4) })
        }
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = dp(8)
            y = dp(220)
        }

        // Drag the circle anywhere; a tap (little movement) opens or closes the panel.
        var downX = 0f; var downY = 0f; var startX = 0; var startY = 0; var moved = false
        circle.setOnTouchListener { _, e ->
            when (e.action) {
                MotionEvent.ACTION_DOWN -> { downX = e.rawX; downY = e.rawY; startX = lp.x; startY = lp.y; moved = false; true }
                MotionEvent.ACTION_MOVE -> {
                    val dx = e.rawX - downX; val dy = e.rawY - downY
                    if (abs(dx) > dp(6) || abs(dy) > dp(6)) moved = true
                    if (moved) { lp.x = startX + dx.toInt(); lp.y = startY + dy.toInt(); wm.updateViewLayout(layout, lp) }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) buttons.visibility = if (buttons.visibility == View.VISIBLE) View.GONE else View.VISIBLE
                    true
                }
                else -> false
            }
        }
        wm.addView(layout, lp)
        root = layout
        params = lp
    }

    private fun refreshViews() {
        if (root == null) return
        if (!ShiftState.active(this) || !ShiftState.enabled(this)) { stopSelf(); return }
        root?.visibility = if (appVisible) View.GONE else View.VISIBLE
        badge.text = ShiftState.badgeText(this)
        ring.progress = ShiftState.progress(this)
        summary.text = statusLine()
        startInForeground() // keeps the notification text current
    }

    private fun openApp() {
        buttons.visibility = View.GONE
        startActivity(
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        )
    }

    private fun changeTrips(delta: Int) {
        ShiftState.setTrips(this, ShiftState.trips(this) + delta)
        refreshViews()
    }

    private fun requestEnd() {
        ShiftState.setEndRequested(this, true)
        buttons.visibility = View.GONE
        startActivity(
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        )
    }

    private fun hideForShift() {
        ShiftState.setEnabled(this, false)
        stopSelf()
    }

    companion object {
        private const val CHANNEL = "shift_bubble"
        private const val NOTIFICATION_ID = 4107

        /** True while the dashboard itself is on screen, so the bubble doesn't cover it. */
        @Volatile var appVisible = false

        /** Start, update or stop the bubble to match the saved shift state. */
        fun refresh(c: Context) {
            val shouldRun = ShiftState.enabled(c) && ShiftState.active(c) && ShiftState.canDraw(c)
            val intent = Intent(c, ShiftBubbleService::class.java)
            if (shouldRun) {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) c.startForegroundService(intent) else c.startService(intent)
                } catch (_: Exception) {
                    // Android can refuse a start from the background; the next app visit retries.
                }
            } else {
                c.stopService(intent)
            }
        }
    }
}
