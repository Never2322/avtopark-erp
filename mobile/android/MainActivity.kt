// Главный экран приложения «Контур» (Android). Сборщик кладёт этот файл вместо сгенерированного Tauri MainActivity.kt,
// подставляя имя пакета. Что добавлено к стандартному экрану Tauri:
//  - cookie входа: интерфейс лежит на телефоне, а данные — на сервере (другой адрес); WebView должен принимать cookie сервера;
//  - скачивание файлов (Excel, вложения, копии): WebView сам скачивать не умеет — отдаём ссылку системному загрузчику Android
//    вместе с cookie входа; файл ложится в «Загрузки», в шторке — уведомление, по нажатию файл открывается.
package __PACKAGE__

import android.app.DownloadManager
import android.net.Uri
import android.os.Environment
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.WebView
import android.widget.Toast

class MainActivity : TauriActivity() {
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
    }

    private inner class Bridge(private val userAgent: String) {
        @JavascriptInterface
        fun download(url: String) {
            runOnUiThread { download(url, userAgent, null, null) }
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
