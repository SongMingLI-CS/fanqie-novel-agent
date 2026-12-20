"""Prepare isolated persisted data for the real HTTP/API browser journey."""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from novel_agent.events import EventRepository
from novel_agent.store import Store


def main():
    store = Store(Path(os.environ['NOVEL_DATA_DIR']) / 'novel.sqlite3')
    novel = store.create_novel('端到端验收项目', {
        'premise': '一封旧信改变了小城的平静。',
        'characters': [{'name': '林舟', 'role': '书店店主'}],
    }, genre='悬疑', volume='第一卷')
    job, _ = store.create_job(novel['id'], 1)
    content = '\n\n'.join([
        '林舟在雨停后推开旧书店的门，门铃发出一声迟缓的轻响。',
        '柜台上的灯还亮着，暖色光线落在摊开的地图边缘。',
        '他把沾湿的信放到桌上，封口处的红蜡印着陌生徽记。',
        '街道尽头传来电车声，仿佛有人正在夜色里赶来。',
    ])
    chapter = store.chapter(novel['id'], 1)
    chapter = store.update_draft(chapter['id'], {
        'title': '雨后的来信',
        'goal': '让林舟收到一封指向旧城区的神秘来信。',
        'content': content,
    })
    store.record_review(chapter['id'], {
        'passed': True,
        'score': 100,
        'issues': [],
        'warnings': [],
        'blockingIssues': [],
    })
    store.db.execute(
        "UPDATE chapters SET foreshadowing_resolved=? WHERE id=?",
        (json.dumps(['旧信背后的寄信人尚未揭晓'], ensure_ascii=False), chapter['id']),
    )
    store.db.commit()
    store.set_status(novel['id'], 1, 'WAITING_APPROVAL')
    store.db.execute("UPDATE jobs SET status='SUCCEEDED' WHERE id=?", (job['id'],))
    store.db.commit()
    events = EventRepository(store)
    events.publish(novel['id'], None, 'agent.stage', {'chapter': 1, 'stage': 'chapter', 'state': 'DONE'})
    events.publish(novel['id'], None, 'llm.delta', {'chapter': 1, 'stage': 'chapter', 'text': '旧信在灯下'} )
    events.publish(novel['id'], None, 'llm.text', {'chapter': 1, 'text': '旧信在灯下留下了一道清晰的红痕。'})
    store.close()


if __name__ == '__main__':
    main()
