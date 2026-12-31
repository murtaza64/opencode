package ai.opencode.desk

import ai.opencode.desk.net.json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PinSyncTest {
    @Test
    fun refs_follow_the_contract_format() {
        assertEquals("lane:opencode/orchestrator", PinSync.ref(Pin("opencode", lane = "orchestrator")))
        assertEquals("session:ses_7efac8ae", PinSync.ref(Pin("opencode", sessionID = "ses_7efac8ae")))
        assertNull(PinSync.ref(Pin("has space", lane = "x")))
        assertEquals(Pin("opencode", lane = "orchestrator"), PinSync.pin("lane:opencode/orchestrator") { null })
        assertEquals(Pin("dotfiles", sessionID = "ses_1"), PinSync.pin("session:ses_1") { "dotfiles" })
        assertEquals(Pin("", sessionID = "ses_1"), PinSync.pin("session:ses_1") { null })
        assertNull(PinSync.pin("bogus:1") { null })
    }

    @Test
    fun listing_parses_the_store_shape() {
        val body = """{"rev":7,"profile":"work","orderIf":true,"pins":[{"ref":"lane:opencode/relay","pinnedAt":5,"order":null,"orderAt":null}],"tombstones":[{"ref":"session:ses_x","at":4}]}"""
        val listing = json.decodeFromString(PinSync.Listing.serializer(), body)
        assertEquals(7, listing.rev)
        assertEquals("lane:opencode/relay", listing.pins.single().ref)
        assertEquals("session:ses_x", listing.tombstones.single().ref)
    }

    @Test
    fun incremental_reads_add_and_tombstone_while_reset_replaces() {
        val first = PinSync.apply(PinSync.Host(), PinSync.Listing(rev = 2, pins = listOf(PinSync.Entry("lane:a/b", 1), PinSync.Entry("session:s1", 2))), null, 10)
        assertTrue(first.supported == true && first.pins.size == 2)
        val delta = PinSync.apply(first, PinSync.Listing(rev = 3, pins = listOf(PinSync.Entry("session:s2", 3)), tombstones = listOf(PinSync.Tombstone("lane:a/b", 3))), 2, 11)
        assertEquals(setOf("session:s1", "session:s2"), delta.pins.keys)
        val reset = PinSync.apply(delta, PinSync.Listing(rev = 9, reset = true, pins = listOf(PinSync.Entry("lane:c/d", 4))), 3, 12)
        assertEquals(setOf("lane:c/d"), reset.pins.keys)
        assertEquals(9, reset.rev)
    }

    @Test
    fun explicit_order_wins_then_oldest_first() {
        val ordered = PinSync.ordered(listOf(PinSync.Entry("c", 1), PinSync.Entry("b", 5, order = 2.0), PinSync.Entry("a", 9, order = 1.0), PinSync.Entry("d", 0)))
        assertEquals(listOf("a", "b", "d", "c"), ordered.map { it.ref })
    }

    @Test
    fun import_sends_only_missing_local_pins_once() {
        val local = listOf(Pin("opencode", lane = "relay"), Pin("opencode", sessionID = "ses_1"), Pin("opencode", lane = "relay"))
        val host = PinSync.Host(supported = true, pins = mapOf("lane:opencode/relay" to PinSync.Entry("lane:opencode/relay")))
        assertEquals(listOf("session:ses_1"), PinSync.importPlan(local, host))
        assertTrue(PinSync.importPlan(local, host.copy(imported = true)).isEmpty())
        assertTrue(PinSync.importPlan(local, host.copy(supported = false)).isEmpty())
        assertTrue(PinSync.importPlan(local, PinSync.Host()).isEmpty())
    }

    @Test
    fun missing_route_means_local_pins_not_an_error() {
        assertTrue(PinSync.unsupported(404))
        assertFalse(PinSync.unsupported(403))
        assertFalse(PinSync.unsupported(503))
    }

    @Test
    fun synced_session_pin_without_editspace_still_resolves() {
        val sessions = mapOf("dotfiles" to listOf(ai.opencode.desk.model.DashSession("ses_9", title = "Tracker sweep", live = "busy", updated = 3.0)))
        val view = Pins.resolve(listOf(Pin("", sessionID = "ses_9")), emptyList(), sessions).single()
        assertEquals("Tracker sweep", view.title)
        assertEquals("busy", view.status)
    }
}
