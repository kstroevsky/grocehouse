package com.kstroevsky.groceries

import android.net.Uri
import android.util.Base64
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

class HouseholdTransferFileWriterPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(HouseholdTransferFileWriterModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}

private class HouseholdTransferFileWriterModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
  override fun getName(): String = "HouseholdTransferFileWriter"

  @ReactMethod
  fun writeChunk(uriString: String, bytesBase64: String, append: Boolean, promise: Promise) {
    try {
      val uri = Uri.parse(uriString)
      if (uri.scheme != "content") throw IOException("Household transfer destination must be a content URI")
      val mode = if (append) "wa" else "w"
      val output = reactApplicationContext.contentResolver.openOutputStream(uri, mode)
        ?: throw IOException("Unable to open household transfer destination")
      output.use { stream ->
        stream.write(Base64.decode(bytesBase64, Base64.NO_WRAP))
      }
      promise.resolve(null)
    } catch (error: Exception) {
      promise.reject("ERR_HOUSEHOLD_TRANSFER_WRITE", error.message, error)
    }
  }

  @ReactMethod
  fun copyToFile(sourceUriString: String, destinationUriString: String, promise: Promise) {
    try {
      val sourceUri = Uri.parse(sourceUriString)
      if (sourceUri.scheme != "content") throw IOException("Household transfer source must be a content URI")
      val destinationUri = Uri.parse(destinationUriString)
      if (destinationUri.scheme != "file") throw IOException("Household transfer retained destination must be a file URI")
      val destinationPath = destinationUri.path
        ?: throw IOException("Household transfer retained destination is invalid")
      val input = reactApplicationContext.contentResolver.openInputStream(sourceUri)
        ?: throw IOException("Unable to open household transfer source")
      input.use { inputStream ->
        FileOutputStream(File(destinationPath), false).use { outputStream ->
          inputStream.copyTo(outputStream)
        }
      }
      promise.resolve(null)
    } catch (error: Exception) {
      promise.reject("ERR_HOUSEHOLD_TRANSFER_COPY", error.message, error)
    }
  }
}
