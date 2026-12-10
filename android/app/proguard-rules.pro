# Keep @JavascriptInterface methods on ReCodeJsBridge so ProGuard/R8 does not strip them in release APKs
-keepclassmembers class com.recodeai.android.ReCodeJsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
-keepattributes *Annotation*
