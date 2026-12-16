package io.github.ricsam.omnichat

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {
    private val model by viewModels<WorkspaceModel>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) handleCallback(intent)
        setContent { Omnichat(model) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleCallback(intent)
    }

    private fun handleCallback(incoming: Intent) {
        // The ongoing huddle notification and an answered ring open the call screen.
        if (incoming.action == CallService.SHOW_CALL) {
            model.callOpen = model.calls.call != null
            return
        }
        if (incoming.action != Intent.ACTION_VIEW) return
        val callback = incoming.dataString.orEmpty()
        incoming.data = null
        model.browserCallback(callback)
    }
}

private val light = lightColorScheme(
    primary = Color(0xFF6045E8), onPrimary = Color.White,
    primaryContainer = Color(0xFFEAE7FF), onPrimaryContainer = Color(0xFF543BD2),
    surface = Color.White, onSurface = Color(0xFF1B1B32),
    surfaceVariant = Color(0xFFF3F4F9), onSurfaceVariant = Color(0xFF62637B),
    outline = Color(0xFF82849B), outlineVariant = Color(0xFFE5E5EF),
    error = Color(0xFFBA3145), errorContainer = Color(0xFFFFF0F2),
)
private val dark = darkColorScheme(
    primary = Color(0xFFAA9BFF), onPrimary = Color(0xFF1C133D),
    primaryContainer = Color(0xFF342D5C), onPrimaryContainer = Color(0xFFB6A9FF),
    surface = Color(0xFF191925), onSurface = Color(0xFFF4F3FF),
    surfaceVariant = Color(0xFF28283A), onSurfaceVariant = Color(0xFFA6A6BF),
    outline = Color(0xFF777991), outlineVariant = Color(0xFF333345),
    error = Color(0xFFFF97AA), errorContainer = Color(0xFF442431),
)

val control = RoundedCornerShape(10.dp)

@Composable
fun OmnichatTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (isSystemInDarkTheme()) dark else light, content = content)
}

@Composable
fun Mark(size: Dp) {
    Image(painterResource(R.drawable.mark), null, Modifier.size(size).clip(control)
        .background(Color(0xFF6045E8)).padding(size / 6))
}

@Composable
fun Avatar(name: String, size: Dp = 40.dp, shape: Shape = CircleShape) {
    val initials = remember(name) {
        name.trim().split(Regex("\\s+")).take(2).joinToString("") {
            if (it.isEmpty()) "" else it.substring(0, it.offsetByCodePoints(0, 1))
        }.uppercase().ifEmpty { "?" }
    }
    Box(Modifier.size(size).background(MaterialTheme.colorScheme.primaryContainer, shape),
        contentAlignment = Alignment.Center) {
        Text(initials, color = MaterialTheme.colorScheme.onPrimaryContainer, fontWeight = FontWeight.Bold,
            fontSize = 14.sp, maxLines = 1)
    }
}

@Composable
fun Caption(text: String, modifier: Modifier = Modifier, lines: Int = 1) {
    Text(text, modifier, style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = lines, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun Omnichat(model: WorkspaceModel) {
    val owner = LocalLifecycleOwner.current
    val user = model.me
    LaunchedEffect(user, owner) {
        if (user == null) return@LaunchedEffect
        owner.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            var first = true
            while (true) {
                if (model.busy) {
                    delay(200)
                    continue
                }
                model.poll(first)
                first = false
                // An open thread refreshes a little more often, like the web client's live view.
                delay(if (model.busy) 250 else if (model.panel == Panel.THREAD) 4_000 else 5_000)
            }
        }
    }
    BackHandler(enabled = model.panel != Panel.INBOX || (user == null && model.config != null)) {
        when {
            model.waitingForBrowser -> model.cancelBrowser()
            user == null -> model.signOut(changeServer = true)
            else -> model.back()
        }
    }
    val call = model.calls.call
    // Declared later, so it takes Back first while the call screen shows.
    BackHandler(enabled = model.callOpen && call != null) { model.callOpen = false }
    LaunchedEffect(model.calls.ended) {
        model.calls.ended?.let {
            model.notice = it
            model.calls.ended = null
        }
    }
    OmnichatTheme {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding(), horizontalAlignment = Alignment.CenterHorizontally) {
                if (model.busy) LinearProgressIndicator(Modifier.fillMaxWidth()) else Spacer(Modifier.height(4.dp))
                if (model.offline) {
                    Text("Can’t refresh · retrying automatically", Modifier.fillMaxWidth()
                        .background(MaterialTheme.colorScheme.surfaceVariant).padding(10.dp), style = MaterialTheme.typography.bodySmall)
                }
                model.notice?.let {
                    Row(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.errorContainer).padding(start = 16.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text(it, Modifier.weight(1f).padding(vertical = 8.dp), color = MaterialTheme.colorScheme.error,
                            style = MaterialTheme.typography.bodyMedium)
                        IconButton({ model.notice = null }) { Icon(Icons.Default.Close, "Dismiss") }
                    }
                }
                if (user != null && call != null && !model.callOpen) CallBar(model, call)
                Column(Modifier.widthIn(max = 780.dp).fillMaxSize()) {
                    when {
                        user == null -> SignIn(model)
                        call != null && model.callOpen -> CallScreen(model, call, user)
                        model.panel == Panel.ACCOUNT -> Account(model, user)
                        model.panel == Panel.ROOM -> key(model.room?.id) { Chat(model, checkNotNull(model.room), user) }
                        model.panel == Panel.THREAD -> key(model.thread?.rootId) {
                            ThreadScreen(model, checkNotNull(model.room), user)
                        }
                        else -> Directory(model, user, model.panel == Panel.PEOPLE)
                    }
                }
            }
        }
    }
}

@Composable
private fun ProviderSignIn(model: WorkspaceModel, config: ServerConfig) {
    val context = LocalContext.current
    if (!config.mobileOidc) {
        Caption("To use single sign-on, ask your administrator to upgrade this server for mobile sign-in. You can still use a local account.", lines = 6)
        return
    }
    if (model.waitingForBrowser) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Caption("Finish in your browser, or try again.", Modifier.weight(1f), lines = 3)
            TextButton(model::cancelBrowser) { Text("Cancel") }
        }
    }
    config.providers.forEach { provider ->
        OutlinedButton(onClick = {
            val url = model.startBrowser(provider) ?: return@OutlinedButton
            try {
                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))
            } catch (_: ActivityNotFoundException) {
                model.cancelBrowser()
                model.notice = "Install a browser to use single sign-on."
            } catch (_: SecurityException) {
                model.cancelBrowser()
                model.notice = "Browser sign-in isn’t permitted on this device."
            }
        }, Modifier.fillMaxWidth().heightIn(min = 50.dp), enabled = !model.busy, shape = control) {
            Text("Continue with ${provider.label}", maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
    Caption("Or sign in with email")
}

@Composable
private fun SignIn(model: WorkspaceModel) {
    val config = model.config
    var address by remember { mutableStateOf("") }
    var email by remember(config) { mutableStateOf("") }
    var password by remember(config) { mutableStateOf("") }
    var reveal by remember(config) { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.widthIn(max = 410.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                Mark(40.dp)
                Text("Omnichat", fontWeight = FontWeight.Bold, fontSize = 22.sp)
            }
            Spacer(Modifier.height(10.dp))
            if (model.loading) {
                Text("Restoring sign-in", style = MaterialTheme.typography.headlineSmall)
                model.origin?.let { Text(it.value) }
                if (!model.busy) {
                    Button(model::restore, shape = control) { Text("Retry") }
                    TextButton({ model.signOut(true) }) { Text("Sign out and change server") }
                }
                return@Column
            }
            if (config == null) {
                Text("Connect to your team", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                Text("Enter the HTTPS address of your Omnichat server.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                OutlinedTextField(address, { address = it }, Modifier.fillMaxWidth(), enabled = !model.busy,
                    label = { Text("Server address") }, placeholder = { Text("https://chat.example.org") },
                    shape = control, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(onGo = { model.connect(address) }))
                Button({ model.connect(address) }, Modifier.fillMaxWidth().heightIn(min = 50.dp),
                    enabled = address.isNotBlank() && !model.busy, shape = control) { Text("Continue") }
                Caption("Your administrator can give you the address. Include the port if needed.", lines = 4)
                return@Column
            }
            Text("Welcome back", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
            Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant, control).padding(14.dp)) {
                Text(config.name, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
                Text(checkNotNull(model.origin).value, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (config.providers.isNotEmpty()) ProviderSignIn(model, config)
            OutlinedTextField(email, { email = it }, Modifier.fillMaxWidth(), enabled = !model.busy,
                label = { Text("Email address") }, singleLine = true, shape = control,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next))
            val ready = !model.busy && email.isNotBlank() && password.isNotEmpty()
            OutlinedTextField(password, { password = it }, Modifier.fillMaxWidth(), enabled = !model.busy,
                label = { Text("Password") }, singleLine = true, shape = control,
                trailingIcon = { TextButton({ reveal = !reveal }) { Text(if (reveal) "Hide" else "Show") } },
                visualTransformation = if (reveal) VisualTransformation.None else PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Go),
                keyboardActions = KeyboardActions(onGo = { if (ready) model.login(email, password) }))
            Button({ model.login(email, password) }, Modifier.fillMaxWidth().heightIn(min = 50.dp),
                enabled = ready, shape = control) { Text("Sign in") }
            TextButton({ model.signOut(true) }, Modifier.align(Alignment.CenterHorizontally), enabled = !model.busy) {
                Text("Change server")
            }
        }
    }
}
