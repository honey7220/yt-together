# 같이보기 (yt-together)

최대 4명이 한 방에 접속해 하나의 유튜브 플레이어를 함께 조작합니다.
재생/일시정지/탐색(±10초, 슬라이더)/영상 바꾸기/대기열/다음 영상이 모두에게 실시간 동기화되고,
각자의 마우스 커서가 플레이어 위에 이름표와 함께 보입니다. 볼륨은 각자 따로입니다.

## 실행
    npm install
    npm start        # http://localhost:3000

방 코드를 정해 입장하고, 친구들에게 `초대 링크 복사` 버튼으로 링크를 보내면 됩니다.

## 무료 배포 (Render 예시)
1. 이 폴더를 GitHub 저장소로 올립니다.
2. render.com → New → Web Service → 저장소 선택
3. Build Command: `npm install` / Start Command: `npm start` / Plan: Free
4. 배포가 끝나면 나오는 https 주소를 4명이 같이 사용합니다.
   (무료 플랜은 한동안 안 쓰면 잠들어서 첫 접속이 30초쯤 걸릴 수 있어요.)

Fly.io, Railway, Glitch 등 WebSocket을 지원하는 Node 호스팅이면 어디든 같은 방식으로 됩니다.

## 알아둘 점
- 방 상태는 서버 메모리에만 있어서 서버가 재시작되면 초기화됩니다.
- 영상 검색 기능은 없고 링크를 붙여넣는 방식입니다 (검색은 YouTube API 키가 필요).
- 퍼가기가 막힌 영상은 재생되지 않습니다.
