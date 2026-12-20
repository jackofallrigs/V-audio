# V audio release (R8) rules.
#
# The app talks JSON over raw TCP/UDP, so R8 must not rename the members that
# survive only through reflection or through the framework calling back into us.

# Service + Activity are instantiated by the Android framework by class name.
-keep class com.wpaudio.AudioStreamService { *; }
-keep class com.wpaudio.MainActivity { *; }

# org.json is provided by the Android framework; keep its API surface intact.
-dontwarn org.json.**

# Kotlin metadata / coroutines intrinsics.
-keepattributes *Annotation*, InnerClasses, Signature
-dontwarn kotlinx.coroutines.**

# Never fail the build on missing framework optional APIs.
-dontwarn android.media.**
-dontwarn android.net.wifi.**
