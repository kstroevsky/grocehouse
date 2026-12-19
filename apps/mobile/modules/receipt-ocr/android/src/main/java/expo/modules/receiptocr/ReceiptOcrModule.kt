package expo.modules.receiptocr

import android.graphics.BitmapFactory
import android.graphics.Rect
import android.net.Uri
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

class ReceiptOcrModule : Module() {
  private class RecognitionRequest(
    val generation: Long,
    val promise: Promise,
  ) {
    val settled = AtomicBoolean(false)
    val cleanedUp = AtomicBoolean(false)
    val lock = Any()
    var recognizer: TextRecognizer? = null
  }

  private sealed class RequestStart {
    data class Started(val request: RecognitionRequest) : RequestStart()
    object Destroyed : RequestStart()
    object Busy : RequestStart()
  }

  private val requestStateLock = Any()
  private val destroyed = AtomicBoolean(false)
  private val generation = AtomicLong(0)
  private val activeRequest = AtomicReference<RecognitionRequest?>(null)

  override fun definition() = ModuleDefinition {
    Name("ReceiptOcr")

    OnCreate {
      synchronized(requestStateLock) {
        destroyed.set(false)
      }
    }

    OnDestroy {
      val request = synchronized(requestStateLock) {
        destroyed.set(true)
        generation.incrementAndGet()
        activeRequest.get()
      }
      request?.let(::cancelRequest)
    }

    AsyncFunction("recognizePrivateImageAsync") { uri: String, promise: Promise ->
      val start = synchronized(requestStateLock) {
        when {
          destroyed.get() -> RequestStart.Destroyed
          activeRequest.get() != null -> RequestStart.Busy
          else -> {
            val request = RecognitionRequest(generation.get() + 1, promise)
            if (activeRequest.compareAndSet(null, request)) {
              generation.incrementAndGet()
              RequestStart.Started(request)
            } else {
              RequestStart.Busy
            }
          }
        }
      }
      val request = when (start) {
        is RequestStart.Started -> start.request
        RequestStart.Destroyed -> {
          promise.reject("ERR_OCR_CANCELLED", "Receipt recognition is unavailable while the module is stopping", null)
          return@AsyncFunction
        }
        RequestStart.Busy -> {
          promise.reject("ERR_OCR_BUSY", "A receipt is already being recognized", null)
          return@AsyncFunction
        }
      }
      if (!isCurrent(request)) {
        cancelRequest(request)
        return@AsyncFunction
      }

      val context = appContext.reactContext
      if (context == null) {
        rejectRequest(request, "ERR_OCR_CONTEXT", "Android context is unavailable", null)
        cleanupRequest(request)
        return@AsyncFunction
      }

      try {
        val parsed = Uri.parse(uri)
        require(parsed.scheme == "file") { "Receipt image must be an app-private file URI" }
        val file = File(requireNotNull(parsed.path)).canonicalFile
        val privateRoots = listOfNotNull(context.filesDir, context.cacheDir, context.externalCacheDir)
          .map { it.canonicalFile.path + File.separator }
        require(privateRoots.any { file.path.startsWith(it) }) { "Receipt image is outside app-private storage" }
        require(file.isFile && file.length() in 1..(25L * 1024 * 1024)) { "Invalid receipt image size" }

        val header = ByteArray(8)
        FileInputStream(file).use { input ->
          var offset = 0
          while (offset < header.size) {
            val count = input.read(header, offset, header.size - offset)
            if (count <= 0) break
            offset += count
          }
          require(offset == header.size) { "Unreadable receipt image" }
        }
        val jpeg = header[0] == 0xff.toByte() && header[1] == 0xd8.toByte()
        val png = header.toList() == listOf(137, 80, 78, 71, 13, 10, 26, 10).map(Int::toByte)
        require(jpeg || png) { "Only JPEG and PNG receipt images are supported" }

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        require(bounds.outWidth > 0 && bounds.outHeight > 0
          && bounds.outWidth.toLong() * bounds.outHeight.toLong() <= 12_000_000L) {
          "Receipt image exceeds the initial recognition memory budget"
        }

        val image = InputImage.fromFilePath(context, Uri.fromFile(file))
        val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
        val task = synchronized(request.lock) {
          if (!isCurrent(request) || request.cleanedUp.get()) {
            recognizer.close()
            null
          } else {
            request.recognizer = recognizer
            recognizer.process(image)
          }
        }
        if (task == null) {
          cancelRequest(request)
          return@AsyncFunction
        }

        task
          .addOnSuccessListener { result ->
            if (!isCurrent(request)) {
              cancelRequest(request)
              return@addOnSuccessListener
            }
            try {
              var lineIndex = 0
              val lines = result.textBlocks.flatMap { block ->
                block.lines.map { line ->
                  lineIndex += 1
                  mapOf(
                    "id" to "line-$lineIndex",
                    "text" to line.text,
                    "bounds" to rect(line.boundingBox),
                    "corners" to line.cornerPoints?.map { point -> mapOf("x" to point.x, "y" to point.y) },
                    "confidence" to confidence(line.confidence),
                    "elements" to line.elements.mapIndexed { elementIndex, element ->
                      mapOf(
                        "id" to "line-$lineIndex-element-${elementIndex + 1}",
                        "text" to element.text,
                        "bounds" to rect(element.boundingBox),
                        "corners" to element.cornerPoints?.map { point -> mapOf("x" to point.x, "y" to point.y) },
                        "confidence" to confidence(element.confidence)
                      )
                    }
                  )
                }
              }
              resolveRequest(request, mapOf(
                "engine" to "mlkit-latin-bundled",
                "imageWidth" to image.width,
                "imageHeight" to image.height,
                "rotationDegrees" to image.rotationDegrees,
                "coordinateSystem" to "mlkit-image-pixels",
                "lines" to lines
              ))
            } catch (error: Exception) {
              rejectRequest(request, "ERR_OCR_RESULT", "Could not serialize recognized text", error)
            }
          }
          .addOnFailureListener { error ->
            rejectRequest(request, "ERR_OCR_RECOGNITION", "Bundled receipt recognition failed", error)
          }
          .addOnCompleteListener {
            cleanupRequest(request)
          }
      } catch (error: Exception) {
        rejectRequest(request, "ERR_OCR_INPUT", error.message ?: "Invalid receipt image", error)
        cleanupRequest(request)
      }
    }
  }

  private fun isCurrent(request: RecognitionRequest): Boolean = (
    !destroyed.get()
      && generation.get() == request.generation
      && activeRequest.get() === request
  )

  private fun resolveRequest(request: RecognitionRequest, value: Map<String, Any?>) {
    val shouldResolve = synchronized(requestStateLock) {
      isCurrent(request) && request.settled.compareAndSet(false, true)
    }
    if (shouldResolve) {
      request.promise.resolve(value)
    } else if (!isCurrent(request)) {
      cancelRequest(request)
    }
  }

  private fun rejectRequest(request: RecognitionRequest, code: String, message: String, cause: Throwable?) {
    val shouldReject = synchronized(requestStateLock) {
      isCurrent(request) && request.settled.compareAndSet(false, true)
    }
    if (shouldReject) {
      request.promise.reject(code, message, cause)
    } else if (!isCurrent(request)) {
      cancelRequest(request)
    }
  }

  private fun cancelRequest(request: RecognitionRequest) {
    if (request.settled.compareAndSet(false, true)) {
      runCatching {
        request.promise.reject("ERR_OCR_CANCELLED", "Receipt recognition was interrupted", null)
      }
    }
    cleanupRequest(request)
  }

  private fun cleanupRequest(request: RecognitionRequest) {
    synchronized(request.lock) {
      if (!request.cleanedUp.compareAndSet(false, true)) return
      try {
        request.recognizer?.close()
      } catch (_: Exception) {
        // The module may be stopping while ML Kit is releasing its native resources.
      } finally {
        request.recognizer = null
        activeRequest.compareAndSet(request, null)
      }
    }
  }

  private fun rect(value: Rect?): Map<String, Int>? = value?.let {
    mapOf("left" to it.left, "top" to it.top, "right" to it.right, "bottom" to it.bottom)
  }

  private fun confidence(value: Float): Float? = value.takeIf { it.isFinite() && it in 0f..1f }
}
