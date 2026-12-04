package expo.modules.axonicnearby

import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothServerSocket
import android.bluetooth.BluetoothSocket
import android.content.Context
import org.json.JSONObject
import java.io.DataInputStream
import java.io.DataOutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Classic Bluetooth carries the same bounded Axon identity frames as local TCP. */
@Suppress("MissingPermission") // Entry points require the Android Nearby devices grant.
internal class AxonBluetooth {
  private class Link(val socket: BluetoothSocket) {
    val input by lazy { DataInputStream(socket.inputStream) }
    val output by lazy { DataOutputStream(socket.outputStream) }
    val reading = AtomicBoolean()
    val writing = AtomicBoolean()
  }
  private class Listener(val socket:BluetoothServerSocket) {
    val accepting=AtomicBoolean()
  }

  private val links = ConcurrentHashMap<String, Link>()
  private val deadlines = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
  @Volatile private var server: Listener? = null

  private fun adapter(context: Context): BluetoothAdapter =
    requireNotNull(context.getSystemService(BluetoothManager::class.java)?.adapter)
      .also { check(it.isEnabled) { "Turn on Bluetooth" } }

  fun paired(context: Context): List<Map<String, String>> =
    adapter(context).bondedDevices.map { mapOf("address" to it.address, "name" to (it.name ?: it.address)) }

  @Synchronized fun listen(context: Context) {
    check(server == null) { "Bluetooth listener already open" }
    server = Listener(adapter(context).listenUsingRfcommWithServiceRecord("Axonic", service))
  }

  @Synchronized private fun reserve(socket: BluetoothSocket): String {
    if (links.size >= 5) {
      socket.close()
      error("Bluetooth axon capacity reached")
    }
    val id = UUID.randomUUID().toString()
    links[id] = Link(socket)
    return id
  }

  fun connect(context: Context, address: String, current: () -> Boolean): String {
    require(BluetoothAdapter.checkBluetoothAddress(address))
    val device = adapter(context).bondedDevices.firstOrNull { it.address == address }
      ?: error("Pair the device in Android settings first")
    val socket = device.createRfcommSocketToServiceRecord(service)
    val id = synchronized(this) {
      if (!current()) { socket.close(); error("Bluetooth session ended") }
      reserve(socket)
    }
    val timeout = deadlines.schedule({ close(id) }, 8, TimeUnit.SECONDS)
    try {
      socket.connect()
      check(current() && links.containsKey(id)) { "Bluetooth session ended" }
      return id
    } catch (error: Exception) {
      close(id)
      throw error
    } finally { timeout.cancel(false) }
  }

  fun accept(): Map<String, String>? {
    val listener = server ?: return null
    check(listener.accepting.compareAndSet(false, true)) { "Bluetooth accept already pending" }
    try {
      val socket = try { listener.socket.accept() } catch (error: java.io.IOException) {
        if (server !== listener) return null
        throw error
      }
      val id = synchronized(this) {
        if (server !== listener || socket.remoteDevice.bondState != android.bluetooth.BluetoothDevice.BOND_BONDED) {
          socket.close()
          return null
        }
        reserve(socket)
      }
      val deadline = deadlines.schedule({ close(id) }, 4, TimeUnit.SECONDS)
      try {
        val hello = read(id)
        val frame = JSONObject(hello)
        val account = frame.optString("account")
        require(frame.optInt("version") == 1 && frame.optString("kind") == "hello" &&
          account.matches(Regex("axonic:1:[0-9a-f]{64}")))
        return mapOf("id" to id, "account" to account, "hello" to hello)
      } catch (_: Exception) {
        close(id)
        return emptyMap() // Reject one connection without stopping the listener.
      } finally { deadline.cancel(false) }
    } finally { listener.accepting.set(false) }
  }

  fun read(id: String): String {
    val link = links[id] ?: error("Bluetooth axon closed")
    check(link.reading.compareAndSet(false, true))
    try {
      val first = link.input.read()
      val deadline = deadlines.schedule({ close(id) }, 4, TimeUnit.SECONDS)
      try { return AxonFrames.read(first, link.input) }
      finally { deadline.cancel(false) }
    } catch (error: Exception) {
      close(id)
      throw error
    } finally { link.reading.set(false) }
  }

  fun write(id: String, raw: String): Boolean {
    val link = links[id] ?: error("Bluetooth axon closed")
    check(link.writing.compareAndSet(false, true))
    val deadline = deadlines.schedule({ close(id) }, 4, TimeUnit.SECONDS)
    try {
      val bytes = AxonFrames.encode(raw)
      link.output.writeInt(bytes.size)
      link.output.write(bytes)
      link.output.flush()
      return true
    } catch (error: Exception) {
      close(id)
      throw error
    } finally { deadline.cancel(false); link.writing.set(false) }
  }

  fun close(id: String) { links.remove(id)?.let { runCatching { it.socket.close() } } }

  @Synchronized fun stop() {
    val listener = server
    server = null
    runCatching { listener?.socket?.close() }
    links.keys.forEach(::close)
  }

  fun destroy() { stop(); deadlines.shutdownNow() }

  private companion object { val service = UUID.fromString("8fc77956-e39a-4f53-aef0-bb274348fe75") }
}
