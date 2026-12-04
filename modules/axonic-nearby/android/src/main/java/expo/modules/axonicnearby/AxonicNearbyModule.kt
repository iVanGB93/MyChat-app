package expo.modules.axonicnearby

import android.app.ActivityManager
import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.SystemClock
import com.facebook.react.bridge.ReactContext
import com.facebook.react.common.LifecycleState
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.Promise
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.security.KeyStore
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Authenticated axon transports, attachment hashing and local identity key derivation.
 * LAN TXT identity is a claim, not authentication. */
class AxonicNearbyModule : Module() {
  private val axons = AxonSockets()
  private val bluetooth = AxonBluetooth()
  @Volatile private var bluetoothEpoch = 0L
  private fun bluetoothForeground() =
    (appContext.reactContext as? ReactContext)?.lifecycleState == LifecycleState.RESUMED &&
      appContext.currentActivity != null
  private val attachmentWorkers = ThreadPoolExecutor(1, 1, 0L, TimeUnit.MILLISECONDS, ArrayBlockingQueue<Runnable>(1))
  private var axonLan: AxonLan? = null
  private var wifiObserver: Pair<ConnectivityManager,ConnectivityManager.NetworkCallback>? = null
  private fun observeWifi() {
    if (wifiObserver != null) return
    val context = appContext.reactContext ?: return
    val manager = context.getSystemService(ConnectivityManager::class.java) ?: return
    var last = axonWifiLink(manager)
    val callback = object : ConnectivityManager.NetworkCallback() {
      private fun changed() {
        val next = axonWifiLink(manager)
        if (last == next) return
        last = next
        context.mainExecutor.execute { runCatching { sendEvent("axonLanChanged", emptyMap<String, Any>()) } }
      }
      override fun onAvailable(network: Network) = changed()
      override fun onLost(network: Network) = changed()
      override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) = changed()
    }
    manager.registerNetworkCallback(NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), callback)
    wifiObserver = manager to callback
  }
  private fun stopWifiObserver() {
    wifiObserver?.let { (manager, callback) -> runCatching { manager.unregisterNetworkCallback(callback) } }
    wifiObserver = null
  }
  private val foregroundGate = AxonForegroundGate()
  private var backgroundClose: java.util.concurrent.ScheduledFuture<*>? = null
  private var callSetupUntil = 0L
  private var wakeUntil = 0L
  private val wakeTimer = Executors.newSingleThreadScheduledExecutor()
  private fun transportAllowed() = foregroundGate.allowed(SystemClock.elapsedRealtime()) || AttachmentUploadJob.transportAllowed() || MessageRecoveryJob.transportAllowed() || protectedCall() || SystemClock.elapsedRealtime() < wakeUntil || SystemClock.elapsedRealtime() < callSetupUntil
  private var connectedCall = false
  private fun protectedCall(): Boolean {
    if (!connectedCall) return false
    val context = appContext.reactContext ?: return false
    val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    @Suppress("DEPRECATION")
    return manager.getRunningServices(Int.MAX_VALUE).any {
      it.service.packageName == context.packageName &&
        it.service.className.endsWith(".MyChatForegroundService") && it.foreground
    }
  }
  private fun closeBackgroundAxons() {
    axonLan?.stop(); axonLan = null; axons.closeAll()
  }
  private val axonWorkers = ThreadPoolExecutor(0, 20, 30L, TimeUnit.SECONDS, java.util.concurrent.SynchronousQueue<Runnable>())
  private fun axonWork(promise: Promise, work: () -> Any?) {
    try { axonWorkers.execute {
      try { promise.resolve(work()) } catch (error: Exception) { promise.reject("AXON_TRANSPORT", "Axon transport unavailable", error) }
    } } catch (error: Exception) { promise.reject("AXON_CAPACITY", "Axon transport busy", error) }
  }
  private fun peerSocketFactory(pem: String?): javax.net.SocketFactory {
    if (pem == null) return SSLSocketFactory.getDefault()
    require(pem.length in 1..4096)
    val certificates = CertificateFactory.getInstance("X.509").generateCertificates(pem.byteInputStream())
    val certificate = certificates.single() as X509Certificate
    certificate.checkValidity()
    require(certificate.basicConstraints >= 0) { "Axon trust anchor must be a CA certificate" }
    val anchors = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
      load(null)
      setCertificateEntry("axon", certificate)
    }
    val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(anchors) }
    val tls = SSLContext.getInstance("TLS").apply { init(null, managers.trustManagers, null) }
    return tls.socketFactory
  }

  private fun openWebSocket(host: String, account: String, pem: String?, promise: Promise) {
    var socket: Socket? = null
    try {
      // This locator is checked by TLS. The shared protocol also checks the expected Axonic peer.
      require(host.length <= 253 && host.split('.').all { it.matches(Regex("[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?")) } && account.matches(Regex("axonic:1:[0-9a-f]{64}")))
      val factory = peerSocketFactory(pem)
      val id = synchronized(this@AxonicNearbyModule) {
        check(transportAllowed()) { "Axon transport requires an active app" }
        val connection = factory.createSocket()
        socket = connection
        axons.reserve(connection, true)
      }
      try {
        axonWorkers.execute {
          try { axons.connectWebSocket(id, host, account); promise.resolve(id) }
          catch (error: Exception) { axons.close(id); promise.reject("AXON_CONNECT", "Internet axon connection failed", error) }
        }
      } catch (error: Exception) { axons.close(id); throw error }
    } catch (error: Exception) {
      runCatching { socket?.close() }
      promise.reject("AXON_CONNECT", "Internet axon connection failed", error)
    }
  }
  override fun definition() = ModuleDefinition {
    Name("AxonicNearby")
    Function("attachmentUploadSchedule") { owner: String -> AttachmentUploadJob.schedule(requireNotNull(appContext.reactContext), owner) }
    Function("attachmentUploadDisarm") { owner: String -> AttachmentUploadJob.disarm(owner) }
    Function("messageRecoveryEnqueue") { raw: String, high: Boolean -> MessageRecoveryJob.enqueue(requireNotNull(appContext.reactContext), raw, high) }
    Function("messageRecoveryCurrent") { token: String -> MessageRecoveryJob.current(token) }
    Function("messageRecoveryComplete") { token: String -> MessageRecoveryJob.complete(token) }
    Function("attachmentUploadScheduled") { owner: String -> AttachmentUploadJob.scheduled(requireNotNull(appContext.reactContext), owner) }
    Function("attachmentUploadCurrent") { token: String -> AttachmentUploadJob.current(token) }
    Function("attachmentUploadState") { token: String, count: Int, percent: Int, state: String -> AttachmentUploadJob.progress(token, count, percent, state) }
    Function("attachmentUploadProgress") { token: String, count: Int, percent: Int -> AttachmentUploadJob.progress(token, count, percent) }
    Function("attachmentUploadComplete") { token: String, outcome: String -> AttachmentUploadJob.complete(token, outcome) }
    AsyncFunction("phoneNetworkInfo") {
      val context = requireNotNull(appContext.reactContext)
      val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
      val network = cm.activeNetwork
      val caps = network?.let { cm.getNetworkCapabilities(it) }
      val link = network?.let { cm.getLinkProperties(it) }
      mapOf(
        "connected" to (network != null),
        "transport" to when {
          caps == null -> "Offline"
          caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "VPN"
          caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "Wi-Fi"
          caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "Mobile data"
          caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "Ethernet"
          else -> "Other"
        },
        "validated" to (caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true),
        "metered" to cm.isActiveNetworkMetered,
        "interfaceName" to link?.interfaceName,
        "addresses" to (link?.linkAddresses?.map { "${it.address.hostAddress}/${it.prefixLength}" } ?: emptyList<String>()),
        "gateways" to (link?.routes?.filter { it.isDefaultRoute }?.mapNotNull { it.gateway?.takeUnless { address -> address.isAnyLocalAddress }?.hostAddress }?.distinct() ?: emptyList<String>()),
        "dns" to (link?.dnsServers?.mapNotNull { it.hostAddress } ?: emptyList<String>()),
        "mtu" to link?.mtu
      )
    }
    Events("axonLanChanged")
    OnStartObserving("axonLanChanged") { synchronized(this@AxonicNearbyModule) { runCatching { observeWifi() } } }
    OnStopObserving("axonLanChanged") { synchronized(this@AxonicNearbyModule) { stopWifiObserver() } }
    Function("axonLanEvents") { true }
    Function("axonLanAvailable") {
      appContext.reactContext?.getSystemService(ConnectivityManager::class.java)?.let { axonWifiLink(it)!=null }
    }
    // Aggregate process clocks only. Deltas distinguish sleep from elapsed
    // callbacks; process CPU covers all threads, not one message or recovery.
    Function("axonClockSnapshot") {
      mapOf("elapsedMs" to SystemClock.elapsedRealtime().toDouble(),
        "uptimeMs" to SystemClock.uptimeMillis().toDouble(),
        "processCpuMs" to android.os.Process.getElapsedCpuTime().toDouble())
    }
    AsyncFunction("notificationCallStyle") { id: String, name: String, video: Boolean ->
      val context = appContext.reactContext ?: throw IllegalStateException("App context unavailable")
      NotificationCallStyle.install(context, id, name, video)
    }
    AsyncFunction("notificationReadActionInShade") { id: String ->
      val context = appContext.reactContext ?: throw IllegalStateException("App context unavailable")
      NotificationReadAction.install(context, id)
    }
    AsyncFunction("pendingMessageNoticeRestores") {
      MessageNoticeRestore.pending(requireNotNull(appContext.reactContext))
    }
    AsyncFunction("forgetMessageNoticeRestore") { id: String, messageId: String? ->
      MessageNoticeRestore.forget(requireNotNull(appContext.reactContext), id, messageId)
    }
    AsyncFunction("clearMessageNoticeRestores") { account: String ->
      MessageNoticeRestore.forgetAccount(requireNotNull(appContext.reactContext), account)
    }
    Function("completeMessageNoticeRestore") { MessageNoticeRestoreJob.complete() }
    // Unlike JS timers, this bounded wake timer does not depend on display frames.
    AsyncFunction("axonMessageWait") { milliseconds: Int, promise: Promise ->
      require(milliseconds in 1..1000)
      wakeTimer.schedule({ promise.resolve(null) }, milliseconds.toLong(), TimeUnit.MILLISECONDS)
    }
    // A verified FCM wake grants a bounded window for authenticated encrypted inbox recovery.
    Function("axonMessageWake") { milliseconds: Int -> synchronized(this@AxonicNearbyModule) {
      require(milliseconds in 0..30000)
      wakeUntil = if (milliseconds == 0) 0L else SystemClock.elapsedRealtime() + milliseconds
      if (milliseconds == 0) { if (!transportAllowed()) closeBackgroundAxons() }
      else wakeTimer.schedule({ synchronized(this@AxonicNearbyModule) {
        if (!transportAllowed()) closeBackgroundAxons()
      } }, milliseconds.toLong(), TimeUnit.MILLISECONDS)
      Unit
    } }

    // Only the verified live call's remaining invitation window; independent of message wakes.
    Function("axonCallSetupWindow") { milliseconds: Int -> synchronized(this@AxonicNearbyModule) {
      require(milliseconds in 0..65000)
      callSetupUntil = if (milliseconds == 0) 0L else SystemClock.elapsedRealtime() + milliseconds
      wakeTimer.schedule({ synchronized(this@AxonicNearbyModule) {
        if (!transportAllowed()) closeBackgroundAxons()
      } }, milliseconds.toLong(), TimeUnit.MILLISECONDS)
      Unit
    } }
    AsyncFunction("axonCallWait") { milliseconds: Int, promise: Promise ->
      require(milliseconds in 0..65000)
      wakeTimer.schedule({ promise.resolve(null) }, milliseconds.toLong(), TimeUnit.MILLISECONDS)
    }

    Function("axonConnectedCall") { enabled: Boolean -> synchronized(this@AxonicNearbyModule) {
      connectedCall = enabled
      if (!transportAllowed()) closeBackgroundAxons()
    } }
    AsyncFunction("axonLanStart") { account: String -> synchronized(this@AxonicNearbyModule) {
      val context = requireNotNull(appContext.reactContext)
      check(transportAllowed()) { "Axon transport requires an active app" }
      axonLan?.stop(); axonLan = null; axons.closeLan()
      val next = AxonLan(context, account, axons) { context.mainExecutor.execute { runCatching { sendEvent("axonLanChanged", emptyMap<String, Any>()) } } }
      axonLan = next
      try { next.start() } catch (error: Exception) { next.stop(); axonLan = null; throw error }
    } }
    Function("axonLanStop") { synchronized(this@AxonicNearbyModule) { axonLan?.stop(); axonLan = null; axons.closeLan() } }
    Function("axonLanSnapshot") { synchronized(this@AxonicNearbyModule) {
      axonLan?.snapshot() ?: mapOf("active" to false, "peers" to emptyList<Map<String, Any>>())
    } }
    AsyncFunction("axonAccept") { promise: Promise ->
      val own = synchronized(this@AxonicNearbyModule) { axonLan }
      axonWork(promise) { own?.accept() }
    }
    Function("axonClaim") { id: String -> axons.claim(id) }
    AsyncFunction("axonBluetoothPaired") { bluetooth.paired(requireNotNull(appContext.reactContext)) }
    AsyncFunction("axonBluetoothListen") { synchronized(this@AxonicNearbyModule) {
      check(bluetoothForeground()) { "Open Axonic to use Bluetooth" }
      bluetooth.listen(requireNotNull(appContext.reactContext))
    } }
    AsyncFunction("axonBluetoothAccept") { promise: Promise -> axonWork(promise) { bluetooth.accept() } }
    AsyncFunction("axonBluetoothConnect") { address: String, promise: Promise ->
      val context = requireNotNull(appContext.reactContext)
      val epoch = bluetoothEpoch
      axonWork(promise) {
        bluetooth.connect(context, address) { bluetoothForeground() && epoch == bluetoothEpoch }
      }
    }
    AsyncFunction("axonBluetoothRead") { id: String, promise: Promise -> axonWork(promise) { bluetooth.read(id) } }
    AsyncFunction("axonBluetoothWrite") { id: String, raw: String, promise: Promise -> axonWork(promise) { bluetooth.write(id, raw) } }
    Function("axonBluetoothClose") { id: String -> bluetooth.close(id) }
    Function("axonBluetoothStop") { synchronized(this@AxonicNearbyModule) { bluetoothEpoch++; bluetooth.stop() } }
    Function("axonEnableMediaLane") { id: String -> axons.enableMediaLane(id) }
    Function("axonEnableBulkAttachments") { id: String -> axons.enableBulkAttachments(id) }
    Function("axonEnableWssBulkAttachments") { id: String -> axons.enableWssBulkAttachments(id) }
    Function("axonEnableBlockStreams") { id: String -> axons.enableBlockStreams(id) }
    Function("axonEnableAttachments") { id: String -> axons.enableAttachments(id) }
    // Experimental identity frames only. Restrict dialing to the current Wi-Fi subnet.
    AsyncFunction("axonConnect") { host: String, port: Int, promise: Promise ->
      val socket = Socket()
      try {
        val address: InetAddress
        val id: String
        synchronized(this@AxonicNearbyModule) {
          val context = requireNotNull(appContext.reactContext)
          check(transportAllowed()) { "Axon transport requires an active app" }
          require(port in 1..65535 && host.matches(Regex("[0-9]{1,3}(\\.[0-9]{1,3}){3}")))
          val parts = host.split('.').map { it.toInt() }
          require(parts.all { it in 0..255 } && parts.joinToString(".") == host)
          require(parts[0] == 10 || (parts[0] == 172 && parts[1] in 16..31) || (parts[0] == 192 && parts[1] == 168))
          address = InetAddress.getByAddress(parts.map { it.toByte() }.toByteArray())
          val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
          val wifi = cm.allNetworks.firstOrNull { n ->
            cm.getNetworkCapabilities(n)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true &&
              cm.getLinkProperties(n)?.linkAddresses?.any { link ->
                val own = link.address.address
                own.size == 4 && link.prefixLength in 1..32 && (0 until link.prefixLength).all { bit ->
                  val mask = 1 shl (7 - bit % 8)
                  (own[bit / 8].toInt() and mask) == (parts[bit / 8] and mask)
                }
              } == true
          } ?: error("No matching Wi-Fi route")
          wifi.bindSocket(socket)
          id = axons.reserve(socket)
        }
        try { axonWorkers.execute {
          try { axons.connect(id, InetSocketAddress(address, port)); promise.resolve(id) }
          catch (error: Exception) { axons.close(id); promise.reject("AXON_CONNECT", "Axon connection failed", error) }
        } } catch (error: Exception) { axons.close(id); throw error }
      } catch (error: Exception) { runCatching { socket.close() }; promise.reject("AXON_CONNECT", "Axon connection unavailable", error) }
    }
    AsyncFunction("axonWssConnect") { host: String, account: String, promise: Promise ->
      openWebSocket(host, account, null, promise)
    }
    AsyncFunction("axonWssConnectWithCertificate") { host: String, account: String, certificate: String, promise: Promise ->
      openWebSocket(host, account, certificate, promise)
    }
    AsyncFunction("axonRead") { id: String, promise: Promise -> axonWork(promise) { axons.read(id) } }
    AsyncFunction("axonReadPacket") { id: String, promise: Promise -> axonWork(promise) { axons.readPacket(id) } }
    AsyncFunction("axonWriteBinary") { id: String, bytes: ByteArray, promise: Promise -> axonWork(promise) { axons.writeBinary(id, bytes); true } }
    AsyncFunction("axonWrite") { id: String, raw: String, promise: Promise -> axonWork(promise) { axons.write(id, raw); true } }
    Function("axonClose") { id: String -> axons.close(id) }
    Function("attachmentSha256") { value: String -> AttachmentHash.sha256(value) }
    // Small bounded synchronous records avoid a per-record Promise/worker hop.
    // Expo converts typed arrays to native copies; crypt clears those copies.
    Function("attachmentStreamSeal") { key:ByteArray,nonce:ByteArray,aad:ByteArray,plain:ByteArray ->
      AttachmentStreamCipher.crypt(true,key,nonce,aad,plain)
    }
    Function("attachmentStreamOpen") { key:ByteArray,nonce:ByteArray,aad:ByteArray,ciphertext:ByteArray ->
      AttachmentStreamCipher.crypt(false,key,nonce,aad,ciphertext)
    }
    // Synchronous rename only: no hash/copy loop and no yield between the JS
    // lease check and replacing the verified prefix.
    // java.nio atomic moves require API 26. On supported API 24/25 devices the
    // method stays absent, so JS negotiates ordinary verified chunks instead.
    if (android.os.Build.VERSION.SDK_INT >= 26) {
      Function("attachmentStageStream") { owner: String, temporary: String, digest: String, bytes: Double ->
        require(bytes.isFinite() && bytes == bytes.toLong().toDouble())
        AttachmentStreamStage.stage(requireNotNull(appContext.reactContext).filesDir, owner, temporary, digest, bytes.toLong())
      }
    }
    AsyncFunction("attachmentDecodeBlock") { base64: String, ciphertextBytes: Int ->
      AttachmentBlockEncryption.decodeEnvelope(base64, ciphertextBytes)
    }
    AsyncFunction("attachmentDecryptBlock") { ciphertext:String,key:String,aad:String,promise:Promise ->
      try { attachmentWorkers.execute {
        try { promise.resolve(AttachmentBlockEncryption.decrypt(ciphertext,key,aad)) }
        catch(error:Exception) { promise.reject("ATTACHMENT_DECRYPT","Attachment block verification failed",error) }
      } } catch(error:Exception) { promise.reject("ATTACHMENT_DECRYPT","Attachment worker unavailable",error) }
    }
    AsyncFunction("attachmentEncryptBlock") { plain:ByteArray,key:String,hash:String,aad:String,promise:Promise ->
      try { attachmentWorkers.execute {
        try { promise.resolve(AttachmentBlockEncryption.encrypt(plain,key,hash,aad)) }
        catch(error:Exception) { promise.reject("ATTACHMENT_PREPARE","Attachment block preparation failed",error) }
        finally { plain.fill(0) }
      } } catch(error:Exception) { plain.fill(0);promise.reject("ATTACHMENT_PREPARE","Attachment worker unavailable",error) }
    }
    AsyncFunction("attachmentStagedFileSha256") { owner: String, id: String, bytes: Double, promise: Promise ->
      try {
        require(bytes.isFinite() && bytes == bytes.toLong().toDouble() && bytes >= 1 && bytes <= 250L * 1024 * 1024)
        val root = requireNotNull(appContext.reactContext).filesDir
        attachmentWorkers.execute {
          try { promise.resolve(AttachmentFileHash.sha256(root, owner, id, true, bytes.toLong(), staged = true)) }
          catch (error: Exception) { promise.reject("ATTACHMENT_VERIFY", "Attachment verification failed", error) }
        }
      } catch (error: Exception) { promise.reject("ATTACHMENT_VERIFY", "Attachment verification unavailable", error) }
    }
    AsyncFunction("attachmentFileSha256") { owner: String, digest: String, completed: Boolean, bytes: Double, promise: Promise ->
      try {
        require(bytes.isFinite() && bytes == bytes.toLong().toDouble() && bytes >= 1 && bytes <= 250L * 1024 * 1024)
        val root = requireNotNull(appContext.reactContext).filesDir
        attachmentWorkers.execute {
          try { promise.resolve(AttachmentFileHash.sha256(root, owner, digest, completed, bytes.toLong())) }
          catch (error: Exception) { promise.reject("ATTACHMENT_VERIFY", "Attachment verification failed", error) }
        }
      } catch (error: Exception) { promise.reject("ATTACHMENT_VERIFY", "Attachment verification unavailable", error) }
    }
    // Explicit account-removal close: a fresh process is required before private-store cleanup.
    Function("closeForDeviceRemoval") {
      android.os.Handler(android.os.Looper.getMainLooper()).post {
        appContext.currentActivity?.finishAndRemoveTask()
        android.os.Process.killProcess(android.os.Process.myPid())
      }
      true
    }
    AsyncFunction("identityScrypt") { password: String, salt: String -> IdentityKdf.derive(password, salt) }
    AsyncFunction("identityRandomBytes") { size: Int ->
      require(size in 1..64)
      val bytes = ByteArray(size)
      java.security.SecureRandom().nextBytes(bytes)
      bytes.joinToString("") { "%02x".format(it) }
    }
    OnActivityEntersForeground { synchronized(this@AxonicNearbyModule) {
      appContext.reactContext?.let { AttachmentUploadJob.resume(it) }; foregroundGate.resume(); backgroundClose?.cancel(false); backgroundClose = null
    } }
    OnActivityEntersBackground { synchronized(this@AxonicNearbyModule) {
      bluetoothEpoch++; bluetooth.stop()
      appContext.reactContext?.let { AttachmentUploadJob.pause(it) }
      val delay = foregroundGate.pause(SystemClock.elapsedRealtime())
      backgroundClose?.cancel(false)
      backgroundClose = wakeTimer.schedule({ synchronized(this@AxonicNearbyModule) {
        if (!transportAllowed()) closeBackgroundAxons()
      } }, delay, TimeUnit.MILLISECONDS)
    } }
    OnDestroy { synchronized(this@AxonicNearbyModule) { stopWifiObserver(); bluetoothEpoch++; bluetooth.destroy(); foregroundGate.destroy(); backgroundClose?.cancel(false); backgroundClose = null; axonLan?.stop(); axonLan = null; axons.destroy(); wakeTimer.shutdownNow(); axonWorkers.shutdownNow(); attachmentWorkers.shutdownNow() } }
  }
}
