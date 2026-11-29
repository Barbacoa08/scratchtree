<script module lang="ts">
  import type { TimingSource } from './measure-moves';
  declare const MOVE_TIMING_SOURCE: TimingSource;
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { getIdentifier } from '@tauri-apps/api/app';
  import { isTauri } from '@tauri-apps/api/core';
  import Workspace from '../../src/lib/components/Workspace.svelte';
  import type { BackupV8 } from '../../src/lib/sync/backup';
  import type { WorkspaceController } from '../../src/lib/workspace/controller';
  import fixture from '../fixtures/library-backups/very-large.json.gz?url&inline';
  import { MemoryRepository } from '../fixtures/memory';
  import {
    measureMoves,
    type BuiltTimingReport,
    type TimingReport,
  } from './measure-moves';

  const identifier = 'tech.barbajoe.scratchtree.movesearch.timing';
  let repository = $state.raw<MemoryRepository>();
  let report = $state<BuiltTimingReport>();

  async function finish(result: TimingReport) {
    const withSource = { ...result, source: MOVE_TIMING_SOURCE };
    report = withSource;
    if (isTauri()) {
      await fetch('http://127.0.0.1:4613/results', {
        method: 'POST',
        mode: 'no-cors',
        body: JSON.stringify(withSource),
      });
    }
  }

  function fail(error: unknown) {
    void finish({ error: String(error) });
  }

  async function prepare() {
    if (isTauri() && (await getIdentifier()) !== identifier)
      throw new Error('Expected the disposable Move timing application.');
    const marker = ';base64,';
    const offset = fixture.indexOf(marker);
    if (offset < 0) throw new Error('Expected an inline synthetic fixture.');
    const compressed = Uint8Array.from(
      atob(fixture.slice(offset + marker.length)),
      (character) => character.charCodeAt(0),
    );
    const stream = new Blob([compressed])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'));
    const backup: BackupV8 = await new Response(stream).json();
    const memory = new MemoryRepository();
    memory.snapshot = {
      items: backup.library.items,
      drafts: backup.device.drafts,
      undoDeleteIds: backup.device.undoDeleteIds,
    };
    repository = memory;
  }

  onMount(() => void prepare().catch(fail));

  function ready(controller: WorkspaceController) {
    void measureMoves(controller.state.snapshot).then(finish, fail);
  }
</script>

{#if repository}
  <Workspace {repository} onready={ready} />
{/if}
{#if report}
  <output hidden data-move-timing>{JSON.stringify(report)}</output>
{/if}
