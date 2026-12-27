package expo.modules.receiptocr

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapRegionDecoder
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.media.ExifInterface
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
      recognize(uri, promise)
    }

    AsyncFunction("recognizePrivateLabelAsync") { uri: String, region: List<Int>, promise: Promise ->
      recognize(uri, promise, region)
    }
  }

  private fun recognize(uri: String, promise: Promise, region: List<Int>? = null) {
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
        return
      }
      RequestStart.Busy -> {
        promise.reject("ERR_OCR_BUSY", "A receipt is already being recognized", null)
        return
      }
    }
    if (!isCurrent(request)) {
      cancelRequest(request)
      return
    }

    val context = appContext.reactContext
    if (context == null) {
      rejectRequest(request, "ERR_OCR_CONTEXT", "Android context is unavailable", null)
      cleanupRequest(request)
      return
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

      val image = if (region == null) {
        InputImage.fromFilePath(context, Uri.fromFile(file))
      } else {
        require(jpeg) { "Label checks require JPEG" }
        labelImage(file, region)
      }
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
        return
      }

      task
        .addOnSuccessListener { result ->
          if (!isCurrent(request)) {
            cancelRequest(request)
            return@addOnSuccessListener
          }
          try {
            if (region != null) {
              val label = result.textBlocks.singleOrNull()?.lines?.singleOrNull()?.text
              resolveRequest(request, mapOf("label" to label))
              return@addOnSuccessListener
            }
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

  // The full scan reports upright pixels. Invert the EXIF transform to
  // decode only the requested region, then render it upright exactly once.
  @Suppress("DEPRECATION")
  private fun labelImage(file: File, region: List<Int>): InputImage {
    require(region.size == 8 && region.all { it in 0..12000 })
    val points = region.chunked(2)
    val dx = (region[2] - region[0]).toFloat()
    val dy = (region[3] - region[1]).toFloat()
    val w = kotlin.math.hypot(dx, dy)
    val h = kotlin.math.hypot((region[6] - region[0]).toFloat(), (region[7] - region[1]).toFloat())
    require(dx > 0 && w in 1f..1024f && h in 1f..256f)
    val cx = (region[2] + region[6]) / 2f
    val cy = (region[3] + region[7]) / 2f
    // QA heuristic: avoid resampling if the baseline drifts less than a
    // quarter of the letter height across the label.
    val deskew = kotlin.math.abs(dy) >= h / 4
    val rect = if (deskew) {
      val margin = (h * 0.2f).toInt() + 1
      Rect(points.minOf { it[0] } - margin, points.minOf { it[1] } - margin,
        points.maxOf { it[0] } + margin, points.maxOf { it[1] } + margin)
    } else {
      val halfWidth = w / 2 + h * 0.18f
      val halfHeight = h * 0.54f
      RectF(cx - halfWidth, cy - halfHeight, cx + halfWidth, cy + halfHeight).let { box ->
        Rect().also { box.round(it) }
      }
    }
    require(!rect.isEmpty && rect.left >= 0 && rect.top >= 0 && rect.width() * rect.height() <= 512 * 1024)
    val orientation = ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)
    val upright = Matrix().apply {
      when (orientation) {
        // Android can report UNDEFINED for JPEGs without an orientation tag.
        // The full-image reader uses the stored pixel order in that case.
        ExifInterface.ORIENTATION_UNDEFINED, ExifInterface.ORIENTATION_NORMAL -> Unit
        ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
        ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
        ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(270f)
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL -> setScale(1f, -1f)
        ExifInterface.ORIENTATION_TRANSPOSE -> { setRotate(90f); postScale(-1f, 1f) }
        ExifInterface.ORIENTATION_TRANSVERSE -> { setRotate(90f); postScale(1f, -1f) }
        else -> throw IllegalArgumentException("Unknown image orientation")
      }
    }
    val raw = Rect()
    val decoder = requireNotNull(BitmapRegionDecoder.newInstance(file.path, false))
    val crop = try {
      val frame = RectF(0f, 0f, decoder.width.toFloat(), decoder.height.toFloat())
      upright.mapRect(frame)
      upright.postTranslate(-frame.left, -frame.top)
      require(rect.right <= frame.width() && rect.bottom <= frame.height())
      val inverse = Matrix()
      require(upright.invert(inverse))
      val mapped = RectF(rect)
      inverse.mapRect(mapped)
      mapped.round(raw)
      requireNotNull(decoder.decodeRegion(raw, null))
    } finally {
      decoder.recycle()
    }
    // Give small label crops enough white margin for the recognizer
    // without stretching the digits or including the adjacent line.
    val minSide = 32
    if (!deskew) {
      val pad = maxOf(rect.height() / 3, (minSide - minOf(rect.width(), rect.height()) + 1) / 2)
      val plain = Bitmap.createBitmap(rect.width() + 2 * pad, rect.height() + 2 * pad, Bitmap.Config.ARGB_8888)
      Canvas(plain).apply {
        drawColor(Color.WHITE)
        translate((pad - rect.left).toFloat(), (pad - rect.top).toFloat())
        concat(upright)
        drawBitmap(crop, raw.left.toFloat(), raw.top.toFloat(), null)
      }
      crop.recycle()
      return InputImage.fromBitmap(plain, 0)
    }
    // Keep neighboring rows outside the deskewed strip and give ML Kit a
    // white margin. Only the small working bitmap receives contrast gain.
    val scale = 1.5f
    val padded = Bitmap.createBitmap(
      maxOf(minSide, ((w + h) * scale).toInt()),
      maxOf(minSide, (h * 1.8f * scale).toInt()),
      Bitmap.Config.ARGB_8888
    )
    val paint = Paint(Paint.FILTER_BITMAP_FLAG).apply {
      colorFilter = ColorMatrixColorFilter(floatArrayOf(
        1.5f, 0f, 0f, 0f, -70f,
        0f, 1.5f, 0f, 0f, -70f,
        0f, 0f, 1.5f, 0f, -70f,
        0f, 0f, 0f, 1f, 0f,
      ))
    }
    Canvas(padded).apply {
      drawColor(Color.WHITE)
      translate(padded.width / 2f, padded.height / 2f)
      scale(scale, scale)
      clipRect(-w / 2 - h * 0.18f, -h * 0.54f, w / 2 + h * 0.18f, h * 0.54f)
      rotate(-Math.toDegrees(kotlin.math.atan2(dy, dx).toDouble()).toFloat())
      translate(-cx, -cy)
      concat(upright)
      drawBitmap(crop, raw.left.toFloat(), raw.top.toFloat(), paint)
    }
    crop.recycle()
    return InputImage.fromBitmap(padded, 0)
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
