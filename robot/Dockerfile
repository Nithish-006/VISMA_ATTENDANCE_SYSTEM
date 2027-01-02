# The 6 AM PagarBook robot (robot/pagarbook_robot.py): Python + Chromium.
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 TZ=Asia/Kolkata
RUN pip install --no-cache-dir playwright==1.60.0 \
    && playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /robot
COPY robot/pagarbook_robot.py .
CMD ["python", "pagarbook_robot.py"]
