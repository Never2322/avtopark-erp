// Главный экран приложения «Контур» (Android). Сборщик кладёт этот файл вместо сгенерированного Tauri MainActivity.kt,
// подставляя имя пакета. Что добавлено к стандартному экрану Tauri:
//  - cookie входа: интерфейс лежит на телефоне, а данные — на сервере (другой адрес); WebView должен принимать cookie сервера;
//  - скачивание файлов (Excel, вложения, копии): WebView сам скачивать не умеет — отдаём ссылку системному загрузчику Android
//    вместе с cookie входа; файл ложится в «Загрузки», в шторке — уведомление, по нажатию файл открывается;
//  - полноэкранный режим: строка состояния (часы, значки) и кнопки навигации спрятаны, свайп от края показывает их ненадолго;
//    часы интерфейс показывает сам в шапке;
//  - вырез экрана под камеру: считаем, насколько WebView заходит под него (и под полосы, если они видны), и отдаём странице
//    как CSS-переменные --native-safe-top / --native-safe-bottom; цвет значков полос интерфейс меняет вместе с темой.
package __PACKAGE__

import android.app.DownloadManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.WebView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlin.math.max
import kotlin.math.roundToInt

class MainActivity : TauriActivity() {
    // сколько CSS-пикселей WebView заходит под строку состояния сверху и под полосу навигации снизу
    @Volatile private var safeTop = 0
    @Volatile private var safeBottom = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // рисуем и в области выреза под камеру: иначе при скрытой строке состояния сверху остаётся чёрная полоса
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        hideSystemBars()
    }

    // после сворачивания, звонка, шторки уведомлений система может вернуть полосы — прячем снова
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    /** Полноэкранный режим: строка состояния (часы, значки) и кнопки навигации спрятаны. Свайп от верхнего или нижнего края
     *  показывает их ненадолго поверх приложения, потом они прячутся сами. */
    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }
        // переход по ссылке на файл (ответ «скачать»)
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            download(url, userAgent, contentDisposition, mimeType)
        }
        // интерфейс сам отдаёт ссылки на файлы сервера: window.KonturAndroid.download(url)
        webView.addJavascriptInterface(Bridge(webView.settings.userAgentString), "KonturAndroid")
        // отступы под системные полосы: пересчитываем при каждом изменении (поворот, полноэкранный режим, вырез)
        ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets -> v.post { measureSafeArea(webView) }; insets }
        webView.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ -> measureSafeArea(v as WebView) }
        ViewCompat.requestApplyInsets(webView)
    }

    /** Насколько WebView перекрыт системными полосами. Считаем по положению на экране, а не по одним insets: если система
     *  уже сама опустила WebView под строку состояния, перекрытия нет и лишний отступ не нужен. */
    private fun measureSafeArea(webView: WebView) {
        val insets = ViewCompat.getRootWindowInsets(webView) ?: return
        val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        val at = IntArray(2).also { webView.getLocationOnScreen(it) }
        val screen = webView.rootView.height
        val density = resources.displayMetrics.density
        val top = (max(0, bars.top - at[1]) / density).roundToInt()
        val bottom = (max(0, at[1] + webView.height - (screen - bars.bottom)) / density).roundToInt()
        if (top == safeTop && bottom == safeBottom) return
        safeTop = top
        safeBottom = bottom
        pushSafeArea(webView)
    }

    private fun pushSafeArea(webView: WebView) {
        webView.evaluateJavascript(
            "(function(s){s.setProperty('--native-safe-top','${safeTop}px');s.setProperty('--native-safe-bottom','${safeBottom}px')})" +
                "(document.documentElement.style)", null)
    }

    private inner class Bridge(private val userAgent: String) {
        @JavascriptInterface
        fun download(url: String) {
            runOnUiThread { download(url, userAgent, null, null) }
        }

        /** Отступы под системные полосы, «верх,низ» в CSS-пикселях: страница спрашивает при загрузке (в том числе после
         *  обновления интерфейса по воздуху), дальше изменения приходят сами. */
        @JavascriptInterface
        fun safeArea(): String = "$safeTop,$safeBottom"

        /** Тёмные значки строки состояния и навигации — для светлой темы, светлые — для тёмной. */
        @JavascriptInterface
        fun statusBar(light: Boolean) {
            runOnUiThread {
                WindowCompat.getInsetsController(window, window.decorView).apply {
                    isAppearanceLightStatusBars = light
                    isAppearanceLightNavigationBars = light
                }
            }
        }
    }

    private fun download(url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
        if (!url.startsWith("https://")) return                 // только файлы с сервера по https
        try {
            val name = URLUtil.guessFileName(url, contentDisposition, mimeType)
            val request = DownloadManager.Request(Uri.parse(url)).apply {
                CookieManager.getInstance().getCookie(url)?.let { addRequestHeader("Cookie", it) }
                userAgent?.let { addRequestHeader("User-Agent", it) }
                if (!mimeType.isNullOrBlank()) setMimeType(mimeType)
                setTitle(name)
                setDescription("Контур")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            }
            (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
            Toast.makeText(this, "Скачивается: $name", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Toast.makeText(this, "Не удалось скачать файл: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }
}
