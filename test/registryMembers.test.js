import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalizeRegistryMemberWebId,
  listRegistryMembers,
} from "../src/solidConnections.js";

test("registry statistics count unique foaf:member WebIDs instead of entry resources", async () => {
  const container = "https://registry.example/project/";
  const documents = new Map([
    [
      container,
      `@prefix ldp: <http://www.w3.org/ns/ldp#> .
       <${container}> a ldp:BasicContainer ;
         ldp:contains <${container}one.ttl>, <${container}duplicate.ttl>,
           <${container}unsafe-member.ttl>, <${container}bad.ttl>,
           <https://external.example.org/ssrf.ttl> .`,
    ],
    [
      `${container}one.ttl`,
      `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
       <#it> a foaf:Group ; foaf:member <https://pod.example/alice/profile#me> .`,
    ],
    [
      `${container}duplicate.ttl`,
      `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
       <#it> a foaf:Group ; foaf:member <https://pod.example/alice/profile#me> .`,
    ],
    [`${container}bad.ttl`, "this is not Turtle"],
    [
      `${container}unsafe-member.ttl`,
      `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
       <#it> a foaf:Group ; foaf:member <https://127.0.0.1/profile#me> .`,
    ],
  ]);
  const fetchedUrls = [];
  const fetch = async (url) => {
    fetchedUrls.push(String(url));
    const body = documents.get(String(url));
    const response = new Response(body || "", {
      status: body === undefined ? 404 : 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  const diagnostics = [];
  const members = await listRegistryMembers(container, fetch, {
    onEntryError: (diagnostic) => diagnostics.push(diagnostic),
  });
  assert.deepEqual(members, ["https://pod.example/alice/profile#me"]);
  assert.deepEqual(diagnostics, [
    { code: "registry-entry-unsafe-member" },
    { code: "registry-entry-unreadable" },
    { code: "registry-entry-unsafe-reference" },
  ]);
  assert.equal(JSON.stringify(diagnostics).includes(container), false);
  assert.equal(fetchedUrls.includes("https://external.example.org/ssrf.ttl"), false);
});

test("registry statistics accept the catalog's encoded WebID entry slugs", async () => {
  const container = "https://registry.example/project/";
  const entry = `${container}member-https%253A%2F%2Fpod.example%2Falice%2Fprofile%2Fcard%23me`;
  const documents = new Map([
    [
      container,
      `@prefix ldp: <http://www.w3.org/ns/ldp#> .
       <${container}> a ldp:BasicContainer ; ldp:contains <${entry}> .`,
    ],
    [
      entry,
      `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
       <#it> a foaf:Group ; foaf:member <https://pod.example/alice/profile#me> .`,
    ],
  ]);
  const fetch = async (url) => {
    const body = documents.get(String(url));
    const response = new Response(body || "", {
      status: body === undefined ? 404 : 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  const diagnostics = [];

  assert.deepEqual(
    await listRegistryMembers(container, fetch, {
      onEntryError: (diagnostic) => diagnostics.push(diagnostic),
    }),
    ["https://pod.example/alice/profile#me"]
  );
  assert.deepEqual(diagnostics, []);
});

test("registry statistics still reject encoded traversal entry references", async () => {
  const container = "https://registry.example/project/";
  const traversal = `${container}%252e%252e%252fprivate.ttl`;
  const fetch = async (url) => {
    const body = String(url) === container
      ? `@prefix ldp: <http://www.w3.org/ns/ldp#> .
         <${container}> a ldp:BasicContainer ; ldp:contains <${traversal}> .`
      : "should not be fetched";
    const response = new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  const diagnostics = [];

  assert.deepEqual(
    await listRegistryMembers(container, fetch, {
      onEntryError: (diagnostic) => diagnostics.push(diagnostic),
    }),
    []
  );
  assert.deepEqual(diagnostics, [{ code: "registry-entry-unsafe-reference" }]);
});

test("registry statistics deduplicate the exact legacy and current TMDT WebID", async () => {
  const container = "https://registry.example/project/";
  const legacyEntry = `${container}legacy.ttl`;
  const currentEntry = `${container}current.ttl`;
  const legacyWebId =
    "https://tmdt-solid-community-server.de/solidtestpod/profile/card#me";
  const currentWebId =
    "https://solid-community-server.tmdt.info/solidtestpod/profile/card#me";
  const documents = new Map([
    [
      container,
      `@prefix ldp: <http://www.w3.org/ns/ldp#> .
       <${container}> a ldp:BasicContainer ;
         ldp:contains <${legacyEntry}>, <${currentEntry}> .`,
    ],
    [
      legacyEntry,
      `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
       <#it> a foaf:Group ; foaf:member <${legacyWebId}> .`,
    ],
    [
      currentEntry,
      `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
       <#it> a foaf:Group ; foaf:member <${currentWebId}> .`,
    ],
  ]);
  const fetch = async (url) => {
    const body = documents.get(String(url));
    const response = new Response(body || "", {
      status: body === undefined ? 404 : 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };

  assert.deepEqual(await listRegistryMembers(container, fetch), [currentWebId]);
});

test("legacy WebID migration is restricted to the exact retired origin", () => {
  assert.equal(
    canonicalizeRegistryMemberWebId(
      "https://tmdt-solid-community-server.de/alice/profile/card#me"
    ),
    "https://solid-community-server.tmdt.info/alice/profile/card#me"
  );

  for (const value of [
    "https://sub.tmdt-solid-community-server.de/alice/profile/card#me",
    "https://tmdt-solid-community-server.de.evil.example/alice/profile/card#me",
    "https://tmdt-solid-community-server.de:8443/alice/profile/card#me",
  ]) {
    assert.equal(canonicalizeRegistryMemberWebId(value), value);
  }
  assert.equal(
    canonicalizeRegistryMemberWebId(
      "https://tmdt-solid-community-server.de/alice/profile/card?view=1#me"
    ),
    ""
  );
});

test("registry entries can be loaded with bounded concurrency and stable ordering", async () => {
  const container = "https://registry.example/concurrent/";
  const entries = ["one", "two", "three", "four"].map(
    (id) => `${container}${id}.ttl`
  );
  let activeEntryRequests = 0;
  let maximumEntryRequests = 0;
  const fetch = async (url) => {
    const target = String(url);
    let body;
    if (target === container) {
      body = `@prefix ldp: <http://www.w3.org/ns/ldp#> .
        <${container}> a ldp:BasicContainer ;
          ldp:contains ${entries.map((entry) => `<${entry}>`).join(", ")} .`;
    } else {
      const index = entries.indexOf(target);
      assert.notEqual(index, -1);
      activeEntryRequests += 1;
      maximumEntryRequests = Math.max(maximumEntryRequests, activeEntryRequests);
      await new Promise((resolve) => setTimeout(resolve, 10 + (3 - index) * 2));
      activeEntryRequests -= 1;
      body = `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
        <#it> foaf:member <https://pod.example/member-${index}/profile/card#me> .`;
    }
    const response = new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: target });
    return response;
  };

  const members = await listRegistryMembers(container, fetch, { concurrency: 2 });
  assert.equal(maximumEntryRequests, 2);
  assert.deepEqual(
    members,
    entries.map(
      (_, index) => `https://pod.example/member-${index}/profile/card#me`
    )
  );
});

test("registry discovery stops at entry and member limits without leaking identities", async () => {
  const container = "https://registry.example/oversized/";
  const entries = Array.from(
    { length: 6 },
    (_, index) => `${container}member-${index}.ttl`
  );
  const fetchedUrls = [];
  const fetch = async (url) => {
    const target = String(url);
    fetchedUrls.push(target);
    const index = entries.indexOf(target);
    const body = target === container
      ? `@prefix ldp: <http://www.w3.org/ns/ldp#> .
         <${container}> a ldp:BasicContainer ;
           ldp:contains ${entries.map((entry) => `<${entry}>`).join(", ")} .`
      : `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
         <#it> foaf:member <https://pod.example/member-${index}/profile/card#me> .`;
    const response = new Response(body, {
      status: index >= 0 || target === container ? 200 : 404,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: target });
    return response;
  };
  const diagnostics = [];

  const members = await listRegistryMembers(container, fetch, {
    concurrency: 2,
    maxEntries: 3,
    maxMembers: 2,
    onLimit: (diagnostic) => diagnostics.push(diagnostic),
  });

  assert.deepEqual(members, [
    "https://pod.example/member-0/profile/card#me",
    "https://pod.example/member-1/profile/card#me",
  ]);
  assert.deepEqual(diagnostics, [
    { code: "registry-entry-limit-exceeded" },
    { code: "registry-member-limit-exceeded" },
  ]);
  assert.equal(fetchedUrls.length, 4, "container plus at most three entries");
  assert.equal(fetchedUrls.some((url) => entries.slice(3).includes(url)), false);
  const serializedDiagnostics = JSON.stringify(diagnostics);
  assert.equal(serializedDiagnostics.includes(container), false);
  assert.equal(serializedDiagnostics.includes("member-0"), false);
});

test("registry entry pages advance deterministically without exposing entry URLs", async () => {
  const container = "https://registry.example/paged/";
  const entries = ["four", "one", "three", "two"].map(
    (id) => `${container}${id}.ttl`
  );
  const fetch = async (url) => {
    const target = String(url);
    const index = entries.indexOf(target);
    const body = target === container
      ? `@prefix ldp: <http://www.w3.org/ns/ldp#> .
         <${container}> a ldp:BasicContainer ;
           ldp:contains ${entries.map((entry) => `<${entry}>`).join(", ")} .`
      : `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
         <#it> foaf:member <https://pod.example/${target.split("/").pop()}/profile/card#me> .`;
    const response = new Response(body, {
      status: index >= 0 || target === container ? 200 : 404,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: target });
    return response;
  };

  const first = await listRegistryMembers(container, fetch, {
    entryOffset: 0,
    includePage: true,
    maxEntries: 2,
    maxMembers: 2,
  });
  const second = await listRegistryMembers(container, fetch, {
    entryOffset: first.nextEntryOffset,
    includePage: true,
    maxEntries: 2,
    maxMembers: 2,
  });

  assert.equal(first.complete, false);
  assert.equal(first.nextEntryOffset, 2);
  assert.equal(second.complete, true);
  assert.equal(second.nextEntryOffset, 4);
  assert.equal(first.revision, second.revision);
  assert.deepEqual([...first.members, ...second.members], [
    "https://pod.example/four.ttl/profile/card#me",
    "https://pod.example/one.ttl/profile/card#me",
    "https://pod.example/three.ttl/profile/card#me",
    "https://pod.example/two.ttl/profile/card#me",
  ]);
  const metadata = JSON.stringify({ ...first, members: undefined });
  assert.equal(metadata.includes(container), false);
  assert.equal(metadata.includes("four.ttl"), false);
});
