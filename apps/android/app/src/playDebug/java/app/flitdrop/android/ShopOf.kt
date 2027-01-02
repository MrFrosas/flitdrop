package app.flitdrop.android

import android.app.Activity
import kotlinx.coroutines.flow.MutableStateFlow

/** Essais seulement : un faux magasin, sans argent ni compte. Jamais dans la version publiée. */
fun shopOf(app: App): Shop? = object : Shop {
    override val price = MutableStateFlow<String?>("5,99 €")
    override val bought = MutableStateFlow<Bought?>(null)
    override fun refresh() = Unit
    override fun buy(activity: Activity) { bought.value = Bought("achat-d-essai-sans-argent-0001", false) }
}
