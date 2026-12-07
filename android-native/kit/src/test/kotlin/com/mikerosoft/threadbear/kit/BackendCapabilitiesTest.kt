package com.mikerosoft.threadbear.kit

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonObject

/** Backend version and capability detection against the shared matrix (shared/cases/backend-capabilities.json). */
class BackendCapabilitiesTest {
    @Test fun theSharedCases() {
        val cases = (parseJson(File("../../shared/cases/backend-capabilities.json").readText()) as JsonObject).arr("cases")!!
        assertTrue(cases.size >= 15)
        for (row in cases) {
            val c = row as JsonObject
            val name = c.str("name")!!
            val input = c.obj("input")!!
            val expect = c.obj("expect")!!
            val api = input.num("apiVersion")!!.wholeCount()!!
            val advertised = input.arr("forkCapabilities")?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { p -> p.isString }?.content }
            val identity = PhoneIdentity(
                name = "phone",
                expiresAt = null,
                apiVersion = api,
                upstreamApiVersion = input.num("upstreamApiVersion")?.wholeCount(),
                forkCapabilities = advertised,
            )
            assertEquals(expect.num("upstreamApiVersion")!!.wholeCount()!!, identity.effectiveUpstreamApiVersion, "$name: upstream")
            val wanted = expect.arr("forkCapabilities")!!.map { (it as kotlinx.serialization.json.JsonPrimitive).content }.sorted()
            val proof = c.obj("proof")
            val resolved = identity.resolvedForkCapabilities(
                botWorkspaceProven = proof?.bool("botWorkspaceAvailable") == true,
                provenCapabilities = if (proof?.bool("botWorkspaceMovePending") == true) listOf("bot.workspaceOwnership") else emptyList(),
            )
            val known = BackendApi.FORK_CAPABILITIES.filter { it in resolved }.sorted()
            assertEquals(wanted, known, "$name: capabilities")
            assertFalse(identity.hasForkCapability("bot.futureThing"), "$name: unknown capability")
            assertEquals(expect.num("legacyForkFloor")!!.wholeCount()!!, BackendApi.legacyForkFloor(api), "$name: legacy fork floor")
        }
    }
}
